// A Notion-like calendar view for Bases.
//
// Every note the base's filters let through is shown on the day of its start date (and on each day up to its end
// date, if that is later). Month or week layout; drag a note to another day to move its start (and end) by the
// same number of days, keeping their times; "+" on a day makes a new note for that day.

import type { Moment } from "moment";
import {
  BasesAllOptions,
  BasesEntry,
  BasesPropertyId,
  BasesView,
  BasesViewConfig,
  Keymap,
  Menu,
  QueryController,
  TFile,
  setIcon,
} from "obsidian";

export const CALENDAR_VIEW_TYPE = "calendar-view";

const KEY = {
  start: "startProperty",
  end: "endProperty",
  color: "colorProperty",
  done: "doneProperty",
  weekStart: "weekStart",
  mode: "calendarMode",
  showTime: "showTime",
  showProps: "showProperties",
  maxItems: "maxItemsPerDay",
  template: "newNoteTemplate",
  open: "openIn",
};

// colours for the status values used in the vault; anything else gets a colour from its name
const KNOWN_COLORS: Record<string, string> = {
  "시작 전": "var(--color-base-50, #888)",
  "진행 중": "var(--color-blue, #3b82f6)",
  "완료": "var(--color-green, #22c55e)",
  Waiting: "var(--color-orange, #f59e0b)",
};

const DAY = "YYYY-MM-DD";
// how far a single note may stretch across days (guards against a bad end date)
const MAX_SPAN_DAYS = 62;

interface Item {
  entry: BasesEntry;
  file: TFile;
  start: Moment;
  end: Moment;
  hasTime: boolean;
  order: number;
}

function moment(...args: unknown[]): Moment {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (window.moment as any)(...args);
}

function propName(id: BasesPropertyId | null): string | null {
  return id && id.startsWith("note.") ? id.slice(5) : null;
}

// a date (or date and time) as written in a property, or null
function parseDate(raw: unknown): { m: Moment; hasTime: boolean } | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const text = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw);
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text.trim());
  if (!match) return null;
  const m = moment(match[1], DAY, true);
  if (!m.isValid()) return null;
  if (match[2] !== undefined) {
    m.hour(Number(match[2])).minute(Number(match[3])).second(Number(match[4] || 0));
    return { m, hasTime: true };
  }
  return { m, hasTime: false };
}

// "2026-12-07T09:00:00" moved by `days`, keeping everything after the date as it was
function shiftDate(raw: unknown, days: number): unknown {
  if (typeof raw !== "string") return raw;
  const match = /^(\d{4}-\d{2}-\d{2})(.*)$/.exec(raw);
  if (!match) return raw;
  return moment(match[1], DAY).add(days, "days").format(DAY) + match[2];
}

function colorFor(value: string): string {
  if (KNOWN_COLORS[value]) return KNOWN_COLORS[value];
  let hash = 0;
  for (const ch of value) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return `hsl(${Math.abs(hash) % 360}, 55%, 55%)`;
}

export function calendarOptions(_config: BasesViewConfig): BasesAllOptions[] {
  return [
    {
      type: "group",
      displayName: "Dates",
      items: [
        { type: "property", key: KEY.start, displayName: "Start date", default: "note.start" },
        { type: "property", key: KEY.end, displayName: "End date (optional)", default: "note.end" },
        {
          type: "dropdown", key: KEY.weekStart, displayName: "Week starts on", default: "monday",
          options: { monday: "Monday", sunday: "Sunday" },
        },
      ],
    },
    {
      type: "group",
      displayName: "Cards",
      items: [
        { type: "property", key: KEY.color, displayName: "Colour by", default: "note.status" },
        { type: "property", key: KEY.done, displayName: "Strike through when ticked", default: "note.done" },
        { type: "toggle", key: KEY.showTime, displayName: "Show start time", default: true },
        { type: "toggle", key: KEY.showProps, displayName: "Show the view's properties", default: false },
        {
          type: "slider", key: KEY.maxItems, displayName: "Notes per day before \"more\" (month)",
          default: 5, min: 1, max: 20,
        },
      ],
    },
    {
      type: "group",
      displayName: "Opening and new notes",
      items: [
        {
          type: "dropdown", key: KEY.open, displayName: "Open notes in", default: "right",
          options: { right: "Pane to the right", tab: "New tab", same: "This pane" },
        },
        {
          type: "text", key: KEY.template, displayName: "New note template (Templater)",
          default: "My life/misc/Templates/Boards/Calendar task.md",
          placeholder: "Empty: a plain new note with its start date set",
        },
      ],
    },
  ];
}

export class CalendarBasesView extends BasesView {
  type = CALENDAR_VIEW_TYPE;
  // for Obsidian's page preview (hovering a note)
  hoverPopover = null;

  private root: HTMLElement;
  private anchor: Moment = moment().startOf("day");
  private expanded = new Set<string>();
  private dragging: { path: string; fromDay: string } | null = null;

  constructor(controller: QueryController, containerEl: HTMLElement) {
    super(controller);
    this.root = containerEl.createDiv("bases-calendar");
  }

  onDataUpdated(): void {
    this.render();
  }

  // ---- options -------------------------------------------------------------------------------------------------

  private opt<T>(key: string, fallback: T): T {
    const value = this.config.get(key);
    return value === undefined || value === null || value === "" ? fallback : (value as T);
  }

  private prop(key: string, fallback: BasesPropertyId | null): BasesPropertyId | null {
    const value = this.config.get(key);
    if (value === undefined) return fallback;
    return this.config.getAsPropertyId(key);
  }

  private get mode(): "month" | "week" {
    return this.opt<string>(KEY.mode, "month") === "week" ? "week" : "month";
  }

  private get weekStartsOnMonday(): boolean {
    return this.opt<string>(KEY.weekStart, "monday") !== "sunday";
  }

  // ---- reading the notes ---------------------------------------------------------------------------------------

  private raw(entry: BasesEntry, id: BasesPropertyId | null): unknown {
    if (!id) return null;
    const name = propName(id);
    if (name) {
      const fm = this.app.metadataCache.getFileCache(entry.file)?.frontmatter;
      if (fm && name in fm) return fm[name];
    }
    const value = entry.getValue(id);
    return value ? value.toString() : null;
  }

  private items(): Item[] {
    const startId = this.prop(KEY.start, "note.start" as BasesPropertyId);
    const endId = this.prop(KEY.end, "note.end" as BasesPropertyId);
    const out: Item[] = [];
    (this.data?.data || []).forEach((entry, order) => {
      const start = parseDate(this.raw(entry, startId));
      if (!start) return;
      const endParsed = parseDate(this.raw(entry, endId));
      let end = endParsed && !endParsed.m.isBefore(start.m) ? endParsed.m : start.m.clone();
      // an end at exactly midnight belongs to the day before
      if (endParsed?.hasTime && end.isAfter(start.m) && end.hour() === 0 && end.minute() === 0) {
        end = end.clone().subtract(1, "minute");
      }
      out.push({ entry, file: entry.file, start: start.m, end, hasTime: start.hasTime, order });
    });
    return out;
  }

  private byDay(items: Item[], from: Moment, to: Moment): Map<string, Item[]> {
    const map = new Map<string, Item[]>();
    for (const item of items) {
      const first = item.start.clone().startOf("day");
      const last = item.end.clone().startOf("day");
      if (last.isBefore(from) || first.isAfter(to)) continue;
      const day = (first.isBefore(from) ? from : first).clone();
      for (let n = 0; n <= MAX_SPAN_DAYS && !day.isAfter(last) && !day.isAfter(to); n++) {
        const key = day.format(DAY);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(item);
        day.add(1, "day");
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        if (a.hasTime !== b.hasTime) return a.hasTime ? -1 : 1;
        const t = a.start.valueOf() - b.start.valueOf();
        return t !== 0 && a.hasTime ? t : a.order - b.order;
      });
    }
    return map;
  }

  // ---- drawing -------------------------------------------------------------------------------------------------

  private range(): { from: Moment; to: Moment } {
    const weekStart = (m: Moment) => {
      const d = m.clone().startOf("day");
      const offset = this.weekStartsOnMonday ? (d.day() + 6) % 7 : d.day();
      return d.subtract(offset, "days");
    };
    if (this.mode === "week") {
      const from = weekStart(this.anchor);
      return { from, to: from.clone().add(6, "days") };
    }
    const from = weekStart(this.anchor.clone().startOf("month"));
    const last = this.anchor.clone().endOf("month").startOf("day");
    const weeks = Math.ceil((last.diff(from, "days") + 1) / 7);
    return { from, to: from.clone().add(weeks * 7 - 1, "days") };
  }

  private render(): void {
    const scroll = this.root.scrollTop;
    this.root.empty();
    this.root.toggleClass("is-week", this.mode === "week");
    this.renderHeader();

    const { from, to } = this.range();
    const days = this.byDay(this.items(), from, to);
    const grid = this.root.createDiv("bases-calendar-grid");
    const head = grid.createDiv("bases-calendar-weekdays");
    for (let i = 0; i < 7; i++) head.createDiv({ cls: "bases-calendar-weekday", text: from.clone().add(i, "days").format("ddd") });

    const today = moment().format(DAY);
    const month = this.anchor.month();
    const body = grid.createDiv("bases-calendar-weeks");
    for (const day = from.clone(); !day.isAfter(to); ) {
      const row = body.createDiv("bases-calendar-week");
      for (let i = 0; i < 7; i++, day.add(1, "day")) {
        this.renderDay(row, day.clone(), days.get(day.format(DAY)) || [], {
          today: day.format(DAY) === today,
          outside: this.mode === "month" && day.month() !== month,
        });
      }
    }
    this.root.scrollTop = scroll;
  }

  private renderHeader(): void {
    const header = this.root.createDiv("bases-calendar-header");
    const { from, to } = this.range();
    const title = this.mode === "month"
      ? this.anchor.format("MMMM YYYY")
      : from.month() === to.month()
        ? `${from.format("MMM D")} – ${to.format("D, YYYY")}`
        : `${from.format("MMM D")} – ${to.format("MMM D, YYYY")}`;
    header.createDiv({ cls: "bases-calendar-title", text: title });

    const controls = header.createDiv("bases-calendar-controls");
    const modes = controls.createDiv("bases-calendar-modes");
    for (const mode of ["month", "week"] as const) {
      const button = modes.createEl("button", { text: mode === "month" ? "Month" : "Week" });
      button.toggleClass("is-active", this.mode === mode);
      button.onclick = () => {
        this.config.set(KEY.mode, mode);
        this.render();
      };
    }
    const step = (n: number) => () => {
      this.anchor = this.anchor.clone().add(n, this.mode === "month" ? "month" : "week");
      this.expanded.clear();
      this.render();
    };
    const prev = controls.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Previous" } });
    setIcon(prev, "chevron-left");
    prev.onclick = step(-1);
    const todayButton = controls.createEl("button", { text: "Today" });
    todayButton.onclick = () => {
      this.anchor = moment().startOf("day");
      this.expanded.clear();
      this.render();
    };
    const next = controls.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Next" } });
    setIcon(next, "chevron-right");
    next.onclick = step(1);
  }

  private renderDay(row: HTMLElement, day: Moment, items: Item[], flags: { today: boolean; outside: boolean }): void {
    const key = day.format(DAY);
    const cell = row.createDiv("bases-calendar-day");
    cell.toggleClass("is-today", flags.today);
    cell.toggleClass("is-outside", flags.outside);
    cell.toggleClass("is-weekend", day.day() === 0 || day.day() === 6);
    cell.dataset.day = key;

    const top = cell.createDiv("bases-calendar-day-top");
    const add = top.createEl("button", { cls: "bases-calendar-add clickable-icon", attr: { "aria-label": `New note on ${key}` } });
    setIcon(add, "plus");
    add.onclick = (evt) => {
      evt.stopPropagation();
      void this.newNote(key);
    };
    const number = top.createDiv({ cls: "bases-calendar-day-number" });
    number.setText(day.date() === 1 && this.mode === "month" ? day.format("MMM D") : String(day.date()));
    if (this.mode === "week") number.setText(day.format("D"));

    const list = cell.createDiv("bases-calendar-items");
    const limit = this.mode === "week" || this.expanded.has(key)
      ? Infinity
      : Math.max(1, Number(this.opt(KEY.maxItems, 5)));
    items.slice(0, limit).forEach((item) => this.renderItem(list, item, key));
    if (items.length > limit) {
      const more = list.createDiv({ cls: "bases-calendar-more", text: `${items.length - limit} more` });
      more.onclick = () => {
        this.expanded.add(key);
        this.render();
      };
    } else if (this.expanded.has(key) && this.mode === "month") {
      const less = list.createDiv({ cls: "bases-calendar-more", text: "Show less" });
      less.onclick = () => {
        this.expanded.delete(key);
        this.render();
      };
    }

    // dropping a note here moves it to this day
    cell.addEventListener("dragover", (evt) => {
      if (!this.dragging) return;
      evt.preventDefault();
      if (evt.dataTransfer) evt.dataTransfer.dropEffect = "move";
      cell.addClass("is-drop-target");
    });
    cell.addEventListener("dragleave", (evt) => {
      if (!cell.contains(evt.relatedTarget as Node)) cell.removeClass("is-drop-target");
    });
    cell.addEventListener("drop", (evt) => {
      evt.preventDefault();
      cell.removeClass("is-drop-target");
      const drag = this.dragging;
      this.dragging = null;
      if (drag) void this.moveNote(drag.path, moment(key, DAY).diff(moment(drag.fromDay, DAY), "days"));
    });
    cell.addEventListener("dblclick", (evt) => {
      if (evt.target === cell || (evt.target as HTMLElement).hasClass?.("bases-calendar-items")) void this.newNote(key);
    });
  }

  private renderItem(list: HTMLElement, item: Item, dayKey: string): void {
    const card = list.createDiv("bases-calendar-item");
    card.dataset.path = item.file.path;

    const colorId = this.prop(KEY.color, "note.status" as BasesPropertyId);
    const colorValue = colorId ? item.entry.getValue(colorId)?.toString() || "" : "";
    if (colorValue && colorValue !== "null") card.style.setProperty("--bases-calendar-color", colorFor(colorValue));
    const doneId = this.prop(KEY.done, "note.done" as BasesPropertyId);
    if (doneId && item.entry.getValue(doneId)?.isTruthy()) card.addClass("is-done");

    const first = item.start.format(DAY) === dayKey;
    const last = item.end.format(DAY) === dayKey;
    card.toggleClass("continues-before", !first);
    card.toggleClass("continues-after", !last);

    const line = card.createDiv("bases-calendar-item-line");
    if (this.opt(KEY.showTime, true) && item.hasTime && first) {
      line.createSpan({ cls: "bases-calendar-item-time", text: item.start.format("HH:mm") });
    }
    line.createSpan({ cls: "bases-calendar-item-title", text: item.file.basename });

    if (this.opt(KEY.showProps, false)) {
      const skip = new Set([this.prop(KEY.start, null), this.prop(KEY.end, null), "file.name"]);
      for (const id of this.config.getOrder()) {
        if (skip.has(id)) continue;
        const value = item.entry.getValue(id);
        const text = value ? value.toString() : "";
        if (!text || text === "null" || text === "false" || text === "[]") continue;
        const prop = card.createDiv("bases-calendar-item-prop");
        prop.createSpan({ cls: "bases-calendar-item-prop-name", text: this.config.getDisplayName(id) });
        prop.createSpan({ text: text === "true" ? "✓" : text });
      }
    }

    card.setAttr("draggable", "true");
    card.addEventListener("dragstart", (evt) => {
      this.dragging = { path: item.file.path, fromDay: dayKey };
      evt.dataTransfer?.setData("text/plain", item.file.path);
      if (evt.dataTransfer) evt.dataTransfer.effectAllowed = "move";
      card.addClass("is-dragging");
    });
    card.addEventListener("dragend", () => {
      this.dragging = null;
      card.removeClass("is-dragging");
      this.root.querySelectorAll(".is-drop-target").forEach((el) => el.removeClass("is-drop-target"));
    });
    card.addEventListener("click", (evt) => void this.open(item.file, evt));
    card.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      const menu = new Menu();
      this.app.workspace.trigger("file-menu", menu, item.file, "bases-calendar");
      menu.showAtMouseEvent(evt);
    });
    card.addEventListener("mouseover", (evt) => {
      this.app.workspace.trigger("hover-link", {
        event: evt, source: "bases", hoverParent: this, targetEl: card, linktext: item.file.path,
      });
    });
  }

  // ---- actions -------------------------------------------------------------------------------------------------

  private async open(file: TFile, evt: MouseEvent): Promise<void> {
    const where = Keymap.isModEvent(evt) ? "tab" : this.opt<string>(KEY.open, "right");
    if (where === "right") {
      // the Board keys plugin keeps reusing one pane on the right; use it when it is there
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const opener = (this.app as any).plugins?.plugins?.["board-keys"]?.opener;
      if (opener) return void opener.open(file.path, "right");
      return void this.app.workspace.getLeaf("split", "vertical").openFile(file);
    }
    await this.app.workspace.getLeaf(where === "tab" ? "tab" : false).openFile(file);
  }

  // move a note's start and end dates by `days`, keeping their times
  private async moveNote(path: string, days: number): Promise<void> {
    if (!days) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    const startName = propName(this.prop(KEY.start, "note.start" as BasesPropertyId));
    const endName = propName(this.prop(KEY.end, "note.end" as BasesPropertyId));
    if (!startName) return;
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      if (fm[startName]) fm[startName] = shiftDate(fm[startName], days);
      if (endName && fm[endName]) fm[endName] = shiftDate(fm[endName], days);
    });
  }

  // a new note on `day`: through the Templater template if there is one (it reads the day from
  // globalThis.basesCalendarDate), otherwise a plain note with its start date set
  private async newNote(day: string): Promise<void> {
    const templatePath = this.opt<string>(KEY.template, "").trim();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const templater = (this.app as any).plugins?.plugins?.["templater-obsidian"]?.templater;
    const template = templatePath ? this.app.vault.getAbstractFileByPath(templatePath) : null;
    if (templater && template instanceof TFile) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).basesCalendarDate = day;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      setTimeout(() => { delete (globalThis as any).basesCalendarDate; }, 60_000);
      await templater.create_new_note_from_template(template);
      return;
    }
    const startName = propName(this.prop(KEY.start, "note.start" as BasesPropertyId));
    await this.createFileForView(undefined, (fm) => {
      if (startName) fm[startName] = day;
    });
  }
}
