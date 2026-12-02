// Layout editor. Works on a copy of the surface; done() hands the result back to the app.
// Tap an empty cell to add a control, tap a control to edit it in the side panel.
import {COLORS, TYPES} from "./controls.js";
import {h} from "./dom.js";

const VALUE_TYPES = ["fader", "knob", "button", "select"];

/** Picks the control that best matches how the module's panel shows this param. */
function typeForParam(p) {
	if (p.kind === "button") return {type: "button", mode: "momentary"};
	if (p.kind === "switch") {
		const positions = p.max - p.min + 1;
		if (p.labels && p.labels.length && positions <= 4) return {type: "select"};
		return {type: "button", mode: positions <= 2 ? "toggle" : "cycle"};
	}
	if (p.kind === "slider") return {type: "fader"};
	return {type: "knob"};
}


export class Editor {
	constructor(opts) {
		this.rack = opts.rack;
		this.toast = opts.toast;
		this.container = opts.container;
		this.surface = opts.surface;
		this.opts = opts;
		this.pageIndex = 0;
		this.selected = null;
		this.moving = false;
		this.lastTarget = null;
		this.presetCache = new Map();
		this.patchList = null;
	}

	get page() {
		return this.surface.pages[this.pageIndex];
	}

	// ---- Grid ----

	render(pageIndex = this.pageIndex) {
		this.pageIndex = Math.min(pageIndex, Math.max(0, this.surface.pages.length - 1));
		if (this.selected && (!this.page || !this.page.controls.includes(this.selected))) {
			this.selected = null;
			this.moving = false;
		}
		const root = this.container;
		root.innerHTML = "";
		root.className = "editor";
		root.removeAttribute("style");
		root.append(this.page ? this.renderGrid() : h("div", {class: "ed-empty"}, "No pages yet. Add one on the right."), this.renderPanel());
	}

	renderGrid() {
		const page = this.page;
		const grid = h("div", {class: "grid ed-grid" + (this.moving ? " moving" : "")});
		grid.style.gridTemplateColumns = `repeat(${page.cols}, minmax(0, 1fr))`;
		grid.style.gridTemplateRows = `repeat(${page.rows}, minmax(0, 1fr))`;

		// Empty cells (behind controls); in move mode, every cell is a drop target
		for (let row = 0; row < page.rows; row++)
			for (let col = 0; col < page.cols; col++) {
				const cell = h("div", {class: "ed-cell", onclick: () => this.cellClicked(col, row)}, this.moving ? "" : "+");
				cell.style.gridColumn = `${col + 1}`;
				cell.style.gridRow = `${row + 1}`;
				grid.append(cell);
			}

		for (const c of page.controls) {
			const card = h("div", {
				class: "ed-card" + (c === this.selected ? " selected" : "") + (this.targetMissing(c) ? " missing" : ""),
				onclick: (e) => {
					e.stopPropagation();
					if (this.moving) return;
					this.selected = c === this.selected ? null : c;
					this.render();
				},
			},
			h("div", {class: "ed-card-type"}, TYPES[c.type] ? TYPES[c.type].name : c.type),
			h("div", {class: "ed-card-label"}, c.label || ""),
			h("div", {class: "ed-card-target"}, this.describe(c)));
			card.style.setProperty("--c", c.color || COLORS[0]);
			card.style.gridColumn = `${c.col + 1} / span ${c.w || 1}`;
			card.style.gridRow = `${c.row + 1} / span ${c.h || 1}`;
			if (this.moving && c === this.selected) card.classList.add("ghost");
			if (this.moving && c !== this.selected) card.style.pointerEvents = "none";
			grid.append(card);
		}
		return grid;
	}

	cellClicked(col, row) {
		if (this.moving && this.selected) {
			if (this.fits(this.selected, col, row, this.selected.w || 1, this.selected.h || 1)) {
				this.selected.col = col;
				this.selected.row = row;
				this.moving = false;
			}
			else {
				this.toast("It doesn't fit there");
			}
			this.render();
			return;
		}
		this.addControl(col, row);
	}

	fits(c, col, row, w, h) {
		const page = this.page;
		if (col < 0 || row < 0 || col + w > page.cols || row + h > page.rows) return false;
		return !page.controls.some((o) => o !== c &&
			col < o.col + (o.w || 1) && o.col < col + w &&
			row < o.row + (o.h || 1) && o.row < row + h);
	}

	addControl(col, row) {
		const c = {type: "fader", col, row, w: 1, h: 1, color: COLORS[this.page.controls.length % COLORS.length]};
		// Continue from the last param used: the next one on the same module
		const next = this.nextTarget();
		if (next) {
			const p = this.rack.param(next.moduleId, next.paramId);
			Object.assign(c, typeForParam(p));
			c.target = next;
			c.label = p.name;
			c.autoLabel = true;
		}
		this.page.controls.push(c);
		this.selected = c;
		this.render();
	}

	nextTarget() {
		const modules = this.rack.modules.filter((m) => m.params.length);
		if (!modules.length) return null;
		let m = this.lastTarget && this.rack.module(this.lastTarget.moduleId);
		if (!m) return {moduleId: modules[0].id, paramId: modules[0].params[0].id};
		const i = m.params.findIndex((p) => p.id === this.lastTarget.paramId);
		const p = m.params[i + 1] || m.params[0];
		return {moduleId: m.id, paramId: p.id};
	}

	targetMissing(c) {
		const t = [c.target, c.x && c.x.target, c.y && c.y.target].filter(Boolean);
		if (c.type === "preset" && c.moduleId !== undefined) t.push({moduleId: c.moduleId});
		return t.some((t) => !this.rack.module(t.moduleId));
	}

	describe(c) {
		const t = (target) => {
			if (!target) return "not mapped";
			const m = this.rack.module(target.moduleId);
			if (!m) return "missing module";
			if (target.paramId === undefined) return this.moduleLabel(m.id);
			const p = m.params.find((p) => p.id === target.paramId);
			return this.moduleLabel(m.id) + " · " + (p ? p.name : "#" + target.paramId);
		};
		switch (c.type) {
			case "xy": return "X: " + t(c.x && c.x.target) + " / Y: " + t(c.y && c.y.target);
			case "snapshot": return `${(c.values || []).length} stored values`;
			case "preset": return c.name ? t({moduleId: c.moduleId}) + " · " + c.name.replace(/\.vcvm$/, "") : "no preset chosen";
			case "patch": return c.name || "no patch chosen";
			case "label": return c.text || "";
			default: return t(c.target);
		}
	}

	/** "VCO", or "VCO 2" when the patch has several modules with the same name. */
	moduleLabel(moduleId) {
		const m = this.rack.module(moduleId);
		if (!m) return "missing";
		const same = this.rack.modules.filter((o) => o.name === m.name);
		return same.length > 1 ? `${m.name} ${same.indexOf(m) + 1}` : m.name;
	}

	modulesChanged() {
		this.presetCache.clear();
		this.render();
	}

	// ---- Pages ----

	addPage() {
		this.surface.pages.push({name: `Page ${this.surface.pages.length + 1}`, cols: 4, rows: 2, controls: []});
		this.selected = null;
		this.opts.setPage(this.surface.pages.length - 1);
		this.opts.refreshTabs();
	}

	/** Pages with one control per param of a module, laid out like a panel read left to right. */
	buildFromModule(moduleId) {
		const m = this.rack.module(moduleId);
		if (!m || !m.params.length) return;
		const params = m.params.filter((p) => !/^#\d+$/.test(p.name));
		const cols = Math.min(6, params.length);
		const rows = Math.min(3, Math.ceil(params.length / cols));
		const perPage = cols * rows;
		const first = this.surface.pages.length;
		for (let i = 0; i < params.length; i += perPage) {
			const chunk = params.slice(i, i + perPage);
			const n = i / perPage;
			const page = {name: this.moduleLabel(m.id) + (n ? ` ${n + 1}` : ""), cols, rows, controls: []};
			chunk.forEach((p, j) => {
				page.controls.push(Object.assign({
					col: j % cols, row: Math.floor(j / cols), w: 1, h: 1,
					label: p.name,
					color: COLORS[this.surface.pages.length % COLORS.length],
					target: {moduleId: m.id, paramId: p.id},
				}, typeForParam(p)));
			});
			this.surface.pages.push(page);
		}
		this.selected = null;
		this.opts.setPage(first);
	}

	// ---- Side panel ----

	renderPanel() {
		const panel = h("aside", {class: "ed-panel"});
		panel.append(h("div", {class: "ed-head"},
			h("strong", {}, "Edit layout"),
			h("button", {onclick: () => this.opts.cancel()}, "Cancel"),
			h("button", {class: "primary", onclick: () => this.opts.done(this.surface)}, "Done")));
		if (this.selected) this.controlPanel(panel, this.selected);
		else this.pagePanel(panel);
		return panel;
	}

	pagePanel(panel) {
		const page = this.page;
		if (page) {
			const usedCols = Math.max(1, ...page.controls.map((c) => c.col + (c.w || 1)));
			const usedRows = Math.max(1, ...page.controls.map((c) => c.row + (c.h || 1)));
			panel.append(
				h("h3", {}, "Page"),
				this.field("Name", h("input", {value: page.name || "", oninput: (e) => { page.name = e.target.value; }, onchange: () => this.opts.refreshTabs()})),
				this.field("Columns", this.stepper(page.cols, Math.max(1, usedCols), 12, (v) => { page.cols = v; this.render(); })),
				this.field("Rows", this.stepper(page.rows, Math.max(1, usedRows), 8, (v) => { page.rows = v; this.render(); })),
				h("div", {class: "ed-row"},
					h("button", {disabled: this.pageIndex === 0, onclick: () => this.movePage(-1)}, "◀ Move"),
					h("button", {disabled: this.pageIndex === this.surface.pages.length - 1, onclick: () => this.movePage(1)}, "Move ▶"),
					h("button", {class: "danger", onclick: () => this.deletePage()}, "Delete page")),
				h("p", {class: "hint"}, "Tap an empty cell to add a control, or tap a control to change it."));
		}

		panel.append(h("h3", {}, "Add pages"), h("button", {onclick: () => this.addPage()}, "+ Empty page"));
		let moduleId = null;
		const choose = this.moduleSelect(null, (id) => { moduleId = id; });
		panel.append(
			this.field("Build from module", choose),
			h("button", {onclick: () => moduleId !== null ? this.buildFromModule(moduleId) : this.toast("Pick a module first")}, "Build pages"),
			h("p", {class: "hint"}, "Creates pages with a control for every knob, switch and button on that module."));
	}

	movePage(dir) {
		const pages = this.surface.pages;
		const i = this.pageIndex, j = i + dir;
		[pages[i], pages[j]] = [pages[j], pages[i]];
		this.opts.setPage(j);
	}

	deletePage() {
		if (!confirm(`Delete page "${this.page.name}"?`)) return;
		this.surface.pages.splice(this.pageIndex, 1);
		this.selected = null;
		this.opts.setPage(Math.max(0, this.pageIndex - 1));
	}

	controlPanel(panel, c) {
		const rerender = () => this.render();
		const typeSelect = h("select", {onchange: (e) => this.changeType(c, e.target.value)},
			Object.entries(TYPES).map(([k, t]) => h("option", {value: k, selected: k === c.type}, t.name)));

		panel.append(
			h("h3", {}, "Control"),
			this.field("Type", typeSelect),
			this.field("Label", h("input", {value: c.label || "", oninput: (e) => { c.label = e.target.value; c.autoLabel = false; }, onchange: rerender})),
			this.field("Colour", h("div", {class: "swatches"}, COLORS.map((col) =>
				h("button", {class: "swatch" + (c.color === col ? " on" : ""), style: {background: col}, onclick: () => { c.color = col; rerender(); }})))),
			this.field("Width", this.stepper(c.w || 1, 1, this.page.cols, (v) => this.resize(c, v, c.h || 1))),
			this.field("Height", this.stepper(c.h || 1, 1, this.page.rows, (v) => this.resize(c, c.w || 1, v))));

		if (VALUE_TYPES.includes(c.type)) {
			panel.append(h("h3", {}, "Parameter"));
			this.targetFields(panel, c, c, "target");
			if (c.type === "fader")
				panel.append(this.field("Touch", this.choice(c.mode || "absolute", {absolute: "Jump to finger", relative: "Drag from current"}, (v) => { c.mode = v; })));
			if (c.type === "button")
				panel.append(this.field("Behaviour", this.choice(c.mode || "momentary", {momentary: "Momentary", toggle: "Toggle", cycle: "Step through"}, (v) => { c.mode = v; rerender(); })));
		}
		else if (c.type === "xy") {
			c.x = c.x || {};
			c.y = c.y || {};
			panel.append(h("h3", {}, "X axis"));
			this.targetFields(panel, c.x, c, "target");
			panel.append(h("h3", {}, "Y axis"));
			this.targetFields(panel, c.y, c, "target");
		}
		else if (c.type === "snapshot") {
			panel.append(h("h3", {}, "Snapshot"),
				h("p", {class: "hint"}, `Stores ${(c.values || []).length} parameter values. Tapping the button recalls them all at once.`),
				h("div", {class: "ed-row"},
					h("button", {onclick: () => { c.values = this.capturePage(c); this.toast(`Captured ${c.values.length} values from this page`); rerender(); }}, "Capture this page"),
					h("button", {onclick: () => { c.values = this.capturePatch(); this.toast(`Captured ${c.values.length} values from the whole patch`); rerender(); }}, "Capture whole patch")));
		}
		else if (c.type === "preset") {
			panel.append(h("h3", {}, "Module preset"),
				this.field("Module", this.moduleSelect(c.moduleId, (id) => { c.moduleId = id; c.name = undefined; rerender(); })));
			if (c.moduleId !== undefined) panel.append(this.field("Preset", this.presetSelect(c)));
		}
		else if (c.type === "patch") {
			panel.append(h("h3", {}, "Patch"), this.field("Load", this.patchSelect(c)),
				h("p", {class: "hint"}, "Patch buttons need a 0.6 s hold, so a stray touch can't switch patches mid-performance."));
		}
		else if (c.type === "label") {
			panel.append(this.field("Text", h("textarea", {rows: 3, oninput: (e) => { c.text = e.target.value; }, onchange: rerender}, c.text || "")));
		}

		panel.append(h("div", {class: "ed-row ed-actions"},
			h("button", {onclick: () => { this.moving = true; this.render(); this.toast("Tap where it should go"); }}, "Move"),
			h("button", {onclick: () => this.duplicate(c)}, "Duplicate"),
			h("button", {class: "danger", onclick: () => this.remove(c)}, "Delete")),
		h("button", {class: "link", onclick: () => { this.selected = null; this.moving = false; rerender(); }}, "← Page settings"));
	}

	changeType(c, type) {
		const old = c.type;
		c.type = type;
		if (type === "xy" && old !== "xy") {
			c.x = {target: c.target};
			c.y = {};
		}
		if (VALUE_TYPES.includes(type) && !c.target && c.x) c.target = c.x.target;
		if (type === "button" && !c.mode) c.mode = "momentary";
		if (type === "fader" && c.mode && c.mode !== "relative") delete c.mode;
		if (type === "preset" && c.target) c.moduleId = c.target.moduleId;
		// Keep automatic labels meaningful: param name for value controls, the type name otherwise
		if (c.autoLabel || !c.label) {
			const p = c.target && this.rack.param(c.target.moduleId, c.target.paramId);
			c.label = VALUE_TYPES.includes(type) || type === "xy" ? (p ? p.name : "") : TYPES[type].name;
			c.autoLabel = true;
		}
		this.render();
	}

	resize(c, w, h) {
		if (!this.fits(c, c.col, c.row, w, h)) {
			this.toast("Not enough free space there. Move or shrink neighbours first.");
			this.render();
			return;
		}
		c.w = w;
		c.h = h;
		this.render();
	}

	duplicate(c) {
		const copy = structuredClone(c);
		const page = this.page;
		for (let row = 0; row < page.rows; row++)
			for (let col = 0; col < page.cols; col++)
				if (this.fits(copy, col, row, copy.w || 1, copy.h || 1)) {
					copy.col = col;
					copy.row = row;
					page.controls.push(copy);
					this.selected = copy;
					this.render();
					return;
				}
		this.toast("No free space on this page");
	}

	remove(c) {
		const list = this.page.controls;
		list.splice(list.indexOf(c), 1);
		this.selected = null;
		this.render();
	}

	capturePage(except) {
		const values = [];
		const add = (t) => {
			if (!t) return;
			const p = this.rack.param(t.moduleId, t.paramId);
			// Momentary buttons have no meaningful state to recall
			if (!p || p.kind === "button") return;
			if (values.some(([m, id]) => m === t.moduleId && id === t.paramId)) return;
			values.push([t.moduleId, t.paramId, this.rack.value(t.moduleId, t.paramId)]);
		};
		for (const c of this.page.controls) {
			if (c === except) continue;
			add(c.target);
			if (c.x) add(c.x.target);
			if (c.y) add(c.y.target);
		}
		return values;
	}

	capturePatch() {
		const values = [];
		for (const m of this.rack.modules)
			for (const p of m.params)
				if (p.kind !== "button") values.push([m.id, p.id, this.rack.value(m.id, p.id)]);
		return values;
	}

	// ---- Field widgets ----

	// A div, not a <label>: clicking a label would activate its first button (e.g. a stepper's "−")
	field(label, input) {
		return h("div", {class: "field"}, h("span", {}, label), input);
	}

	stepper(value, min, max, onchange) {
		const set = (v) => { if (v >= min && v <= max && v !== value) onchange(v); };
		return h("div", {class: "stepper"},
			h("button", {disabled: value <= min, onclick: (e) => { e.preventDefault(); set(value - 1); }}, "−"),
			h("output", {}, value),
			h("button", {disabled: value >= max, onclick: (e) => { e.preventDefault(); set(value + 1); }}, "+"));
	}

	choice(value, options, onchange) {
		return h("select", {onchange: (e) => onchange(e.target.value)},
			Object.entries(options).map(([k, label]) => h("option", {value: k, selected: k === value}, label)));
	}

	moduleSelect(selectedId, onchange) {
		const sel = h("select", {onchange: (e) => onchange(e.target.value === "" ? null : Number(e.target.value))},
			h("option", {value: ""}, "Choose a module…"),
			this.rack.modules.filter((m) => m.params.length).map((m) =>
				h("option", {value: m.id, selected: m.id === selectedId}, this.moduleLabel(m.id) + (m.pluginName ? ` (${m.pluginName})` : ""))));
		if (selectedId !== null && selectedId !== undefined && !this.rack.module(selectedId))
			sel.prepend(h("option", {value: selectedId, selected: true}, "Missing module"));
		return sel;
	}

	/** Module + param pickers and an optional range for obj[prop] = {moduleId, paramId}. */
	targetFields(panel, obj, control, prop) {
		const t = obj[prop];
		const rerender = () => this.render();
		const setTarget = (moduleId, paramId) => {
			obj[prop] = {moduleId, paramId};
			this.lastTarget = obj[prop];
			delete obj.min;
			delete obj.max;
			const p = this.rack.param(moduleId, paramId);
			// Name the control after its param unless the user already named it
			if (p && (!control.label || control.autoLabel)) {
				control.label = control.type === "xy" ? (control.label || p.name) : p.name;
				control.autoLabel = true;
			}
			if (p && control === obj && control.type === "button" && p.kind === "switch") control.mode = typeForParam(p).mode || control.mode;
			rerender();
		};

		panel.append(this.field("Module", this.moduleSelect(t ? t.moduleId : null, (id) => {
			if (id === null) return;
			const m = this.rack.module(id);
			setTarget(id, m.params[0].id);
		})));
		const m = t && this.rack.module(t.moduleId);
		if (!m) return;
		panel.append(this.field("Parameter", h("select", {onchange: (e) => setTarget(m.id, Number(e.target.value))},
			m.params.map((p) => h("option", {value: p.id, selected: p.id === t.paramId}, `${p.name}  (${p.kind})`)))));

		const p = this.rack.param(t.moduleId, t.paramId);
		if (!p || p.kind === "button") return;
		const num = (key, placeholder) => h("input", {
			type: "number", step: "any", placeholder: String(+placeholder.toPrecision(4)), value: obj[key] ?? "",
			onchange: (e) => {
				const v = e.target.value === "" ? undefined : Number(e.target.value);
				if (v === undefined) delete obj[key];
				else obj[key] = v;
			},
		});
		panel.append(h("div", {class: "ed-row range"},
			this.field("Range from", num("min", p.min)),
			this.field("to", num("max", p.max))),
		h("p", {class: "hint"}, `Limits the control to part of the parameter. Full range is ${+p.min.toPrecision(4)} to ${+p.max.toPrecision(4)} in Rack's internal values, which can differ from the displayed units. Leave empty for the full range.`));
	}

	presetSelect(c) {
		const sel = h("select", {onchange: (e) => {
			const [source, ...rest] = e.target.value.split(":");
			c.source = source;
			c.name = rest.join(":");
			if (!c.label || c.autoLabel) {
				c.label = c.name.replace(/\.vcvm$/, "").split("/").pop();
				c.autoLabel = true;
			}
			this.render();
		}}, h("option", {value: ""}, "Loading presets…"));
		const fill = (r) => {
			sel.innerHTML = "";
			sel.append(h("option", {value: ""}, r.factory.length + r.user.length ? "Choose a preset…" : "This module has no presets"));
			for (const [source, names] of [["factory", r.factory], ["user", r.user]]) {
				if (!names.length) continue;
				sel.append(h("optgroup", {label: source === "factory" ? "Factory" : "User"},
					names.map((n) => h("option", {value: `${source}:${n}`, selected: c.source === source && c.name === n}, n.replace(/\.vcvm$/, "")))));
			}
		};
		if (this.presetCache.has(c.moduleId)) fill(this.presetCache.get(c.moduleId));
		else this.rack.request("listPresets", {moduleId: c.moduleId}).then((r) => {
			this.presetCache.set(c.moduleId, r);
			fill(r);
		}).catch((e) => this.toast(e.message));
		return sel;
	}

	patchSelect(c) {
		const sel = h("select", {onchange: (e) => {
			c.name = e.target.value || undefined;
			if (c.name && (!c.label || c.autoLabel)) {
				c.label = c.name.replace(/\.vcv$/, "").split("/").pop();
				c.autoLabel = true;
			}
			this.render();
		}}, h("option", {value: ""}, "Loading patches…"));
		const fill = (patches) => {
			sel.innerHTML = "";
			sel.append(h("option", {value: ""}, patches.length ? "Choose a patch…" : "No patches in the patches folder"));
			for (const n of patches) sel.append(h("option", {value: n, selected: n === c.name}, n.replace(/\.vcv$/, "")));
		};
		if (this.patchList) fill(this.patchList);
		else this.rack.request("listPatches").then((r) => {
			this.patchList = r.patches;
			fill(r.patches);
		}).catch((e) => this.toast(e.message));
		return sel;
	}
}
