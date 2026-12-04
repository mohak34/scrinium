<script lang="ts">
	import { onMount } from 'svelte';
	import { usePageCommands } from '$lib/stores/palette';
	import {
		tasks,
		loadTasks,
		createTask,
		updateTask,
		openTask,
		openTaskId,
		topLevel,
		isOverdue,
		dueTimeValue,
		projects,
		type Task
	} from '$lib/stores/tasks';
	import { projectStyle, colorVar } from '$lib/projects';
	import { projectName, selectTasks } from '$lib/taskModel';
	import { connectCalendar } from '$lib/auth-client';
	import { eventOnDay, eventStart, type CalendarEvent, type CalendarSource } from '$lib/calendar';
	import AppSwitcher from '$lib/components/AppSwitcher.svelte';
	import PageFooter from '$lib/components/PageFooter.svelte';

	const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

	const today = new Date();
	let viewYear = $state(today.getFullYear());
	let viewMonth = $state(today.getMonth());
	let selected = $state(dayKey(today.getFullYear(), today.getMonth(), today.getDate()));
	let gev = $state<CalendarEvent[]>([]);
	let calendars = $state<CalendarSource[]>([]);
	// Calendars switched off in the header, by name; kept per browser.
	const HIDDEN_KEY = 'scrinium:hiddenCalendars';
	let hidden = $state<string[]>([]);
	let gridH = $state(0);
	let calendarState = $state<'loading' | 'connected' | 'disconnected' | 'error'>('loading');
	// Bumped on focus and on a timer so events added elsewhere (phone, an
	// agent) show up without a reload.
	let refresh = $state(0);
	let connectFailed = $state(false);
	let shownMonth = '';
	// Events per grid month for this visit, so a month seen before (or
	// prefetched next to the one on screen) shows at once while it refreshes.
	const monthEvents = new Map<string, CalendarEvent[]>();

	async function fetchMonth(y: number, m: number, signal?: AbortSignal) {
		const [from, to] = gridRange(y, m);
		const res = await fetch(`/api/calendar/events?from=${from}&to=${to}`, { cache: 'no-store', signal });
		if (!res.ok) throw new Error(`calendar ${res.status}`);
		const data = (await res.json()) as {
			events: CalendarEvent[];
			calendars?: CalendarSource[];
			needsConnect?: boolean;
		};
		if (!data.needsConnect) monthEvents.set(`${y}-${m}`, data.events);
		if (data.calendars) calendars = data.calendars;
		return data;
	}

	// Google overlay for the visible grid. Local tasks render regardless. A
	// refresh keeps the old events on screen until the new ones arrive; a
	// month change shows that month's cached events or none, so last month's
	// events never sit on this grid.
	$effect(() => {
		const y = viewYear;
		const m = viewMonth;
		void refresh;
		const month = `${y}-${m}`;
		if (month !== shownMonth) {
			shownMonth = month;
			const cached = monthEvents.get(month);
			gev = cached ?? [];
			calendarState = cached ? 'connected' : 'loading';
		}
		const ctl = new AbortController();
		(async () => {
			try {
				const data = await fetchMonth(y, m, ctl.signal);
				if (ctl.signal.aborted) return;
				gev = data.events;
				calendarState = data.needsConnect ? 'disconnected' : 'connected';
				if (data.needsConnect) return;
				for (const d of [-1, 1]) {
					const n = new Date(y, m + d, 1);
					if (!monthEvents.has(`${n.getFullYear()}-${n.getMonth()}`)) {
						void fetchMonth(n.getFullYear(), n.getMonth()).catch(() => {});
					}
				}
			} catch {
				if (!ctl.signal.aborted) calendarState = 'error';
			}
		})();
		return () => ctl.abort();
	});

	async function connect() {
		connectFailed = false;
		try {
			await connectCalendar();
		} catch {
			connectFailed = true;
		}
	}

	const calendarNote = $derived(
		connectFailed
			? 'Google Calendar connection failed'
			: {
					loading: 'Loading Google Calendar',
					connected: 'Google Calendar connected',
					disconnected: 'Google Calendar not connected',
					error: 'Google Calendar unavailable'
				}[calendarState]
	);

	function gridRange(y: number, m: number): [number, number] {
		const first = new Date(y, m, 1);
		const lead = (first.getDay() + 6) % 7;
		const from = new Date(y, m, 1 - lead).getTime();
		const to = new Date(y, m, 1 - lead + 42).getTime();
		return [from, to];
	}

	function fmtTime(ts: number | string): string {
		try {
			return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
		} catch {
			return '';
		}
	}

	onMount(() =>
		usePageCommands([
			{ label: 'Previous month', hint: 'Calendar', run: () => shiftMonth(-1) },
			{ label: 'Next month', hint: 'Calendar', run: () => shiftMonth(1) },
			{ label: 'Jump to today', hint: 'Calendar', run: goToday }
		])
	);

	onMount(() => {
		try {
			const saved: unknown = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? '[]');
			if (Array.isArray(saved)) hidden = saved.filter((x): x is string => typeof x === 'string');
		} catch {
			hidden = [];
		}
	});

	function toggleCalendar(name: string) {
		hidden = hidden.includes(name) ? hidden.filter((x) => x !== name) : [...hidden, name];
		localStorage.setItem(HIDDEN_KEY, JSON.stringify(hidden));
	}

	onMount(() => {
		void loadTasks();
		connectFailed = new URLSearchParams(location.search).has('calendarError');
		const again = () => {
			if (document.visibilityState !== 'visible') return;
			const n = new Date();
			todayKey = dayKey(n.getFullYear(), n.getMonth(), n.getDate());
			refresh++;
		};
		window.addEventListener('focus', again);
		document.addEventListener('visibilitychange', again);
		const timer = setInterval(again, 5 * 60000);
		return () => {
			window.removeEventListener('focus', again);
			document.removeEventListener('visibilitychange', again);
			clearInterval(timer);
		};
	});

	function dayKey(y: number, m: number, d: number): string {
		return `${y}-${m}-${d}`;
	}

	function keyOf(ts: number): string {
		const d = new Date(ts);
		return dayKey(d.getFullYear(), d.getMonth(), d.getDate());
	}

	interface Cell {
		y: number;
		m: number;
		d: number;
		inMonth: boolean;
		key: string;
	}

	const cells = $derived.by((): Cell[] => {
		// Monday-first grid covering the view month.
		const first = new Date(viewYear, viewMonth, 1);
		const lead = (first.getDay() + 6) % 7;
		const out: Cell[] = [];
		for (let i = 0; i < 42; i++) {
			const dt = new Date(viewYear, viewMonth, 1 - lead + i);
			const y = dt.getFullYear();
			const m = dt.getMonth();
			const d = dt.getDate();
			out.push({ y, m, d, inMonth: m === viewMonth, key: dayKey(y, m, d) });
		}
		// Drop a fully out-of-month trailing week.
		if (cellsTrim(out)) return out.slice(0, 35);
		return out;
	});

	function cellsTrim(out: Cell[]): boolean {
		return out.slice(35).every((c) => !c.inMonth);
	}

	// Every planned task, subtasks included: a dated subtask is a date too.
	const planned = $derived(selectTasks($tasks, 'all'));
	const titles = $derived(new Map($tasks.map((t) => [t.id, t.title])));

	const byDay = $derived.by(() => {
		const map = new Map<string, Task[]>();
		for (const t of planned) {
			if (t.due_at == null) continue;
			const k = keyOf(t.due_at);
			if (!map.has(k)) map.set(k, []);
			map.get(k)!.push(t);
		}
		for (const list of map.values()) {
			list.sort((a, b) => (a.due_at ?? 0) - (b.due_at ?? 0));
		}
		return map;
	});

	const undated = $derived(topLevel(planned).filter((t) => t.due_at == null && t.status !== 'done'));

	const selectedTasks = $derived.by(() => {
		const list = byDay.get(selected) ?? [];
		return [...list].sort((a, b) => (a.due_at ?? 0) - (b.due_at ?? 0));
	});

	// Multi-day events show on every day they cover.
	const eventsByDay = $derived.by(() => {
		const sorted = gev.filter((e) => !hidden.includes(e.calendar)).sort((a, b) => eventStart(a) - eventStart(b));
		const map = new Map<string, CalendarEvent[]>();
		for (const c of cells) {
			const day = new Date(c.y, c.m, c.d);
			const list = sorted.filter((e) => eventOnDay(e, day));
			if (list.length) map.set(c.key, list);
		}
		return map;
	});

	const selectedEvents = $derived(eventsByDay.get(selected) ?? []);

	// Rows a day cell has room for: cell height minus padding and the date,
	// over the 20px row plus 3px gap. Every cell in the grid is the same size.
	const rowsFit = $derived(Math.max(1, Math.floor(((gridH - 34) / (cells.length / 7) - 14 - 24 + 3) / 23)));

	type DayItem =
		| { kind: 'allDay'; e: CalendarEvent }
		| { kind: 'task'; t: Task }
		| { kind: 'event'; e: CalendarEvent };

	// All-day events first, then the day's tasks, then the timed schedule.
	function dayItems(key: string): DayItem[] {
		const evs = eventsByDay.get(key) ?? [];
		return [
			...evs.filter((e) => e.allDay).map((e) => ({ kind: 'allDay' as const, e })),
			...(byDay.get(key) ?? []).map((t) => ({ kind: 'task' as const, t })),
			...evs.filter((e) => !e.allDay).map((e) => ({ kind: 'event' as const, e }))
		];
	}

	// "10a", "11:30a", "1p": short enough for the cell's time column.
	function shortTime(ts: number | string): string {
		const d = new Date(ts);
		const h = d.getHours() % 12 || 12;
		const m = d.getMinutes();
		return `${h}${m ? `:${String(m).padStart(2, '0')}` : ''}${d.getHours() < 12 ? 'a' : 'p'}`;
	}

	const selectedLabel = $derived.by(() => {
		const [y, m, d] = selected.split('-').map(Number);
		try {
			return new Date(y, m, d).toLocaleDateString([], {
				weekday: 'long',
				month: 'long',
				day: 'numeric'
			});
		} catch {
			return '';
		}
	});

	const monthLabel = $derived.by(() => {
		try {
			return new Date(viewYear, viewMonth, 1).toLocaleDateString([], {
				month: 'long',
				year: 'numeric'
			});
		} catch {
			return '';
		}
	});

	// Follows the clock so a tab left open overnight highlights the new day.
	let todayKey = $state(dayKey(today.getFullYear(), today.getMonth(), today.getDate()));

	function shiftMonth(dir: 1 | -1) {
		const d = new Date(viewYear, viewMonth + dir, 1);
		viewYear = d.getFullYear();
		viewMonth = d.getMonth();
		selected = dayKey(viewYear, viewMonth, 1);
	}

	function goToday() {
		const n = new Date();
		viewYear = n.getFullYear();
		viewMonth = n.getMonth();
		selected = dayKey(n.getFullYear(), n.getMonth(), n.getDate());
	}

	function statusIcon(t: Task): string {
		if (t.status === 'done') return 'check_circle';
		if (t.status === 'doing') return 'clock_loader_40';
		if (t.status === 'waiting') return 'hourglass_top';
		return 'radio_button_unchecked';
	}


	function dayStart(key: string): number {
		const [y, m, d] = key.split('-').map(Number);
		return new Date(y, m, d).getTime();
	}

	// Drag a task onto a day to (re)schedule it; a set time of day survives.
	let dragId = $state<string | null>(null);
	let overDay = $state<string | null>(null);

	// A task's project color, as a faint background; Quotidian tasks stay untinted.
	const tint = (t: Task) =>
		t.project ? colorVar(projectStyle(t.project, $projects.find((p) => p.path === t.project)).color) : undefined;

	function dragStart(t: Task, e: DragEvent) {
		dragId = t.id;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			e.dataTransfer.setData('text/plain', t.id);
		}
	}

	async function dropOn(key: string, e: DragEvent) {
		e.preventDefault();
		const id = dragId ?? e.dataTransfer?.getData('text/plain');
		dragId = null;
		overDay = null;
		const t = id ? $tasks.find((x) => x.id === id) : null;
		if (!t) return;
		const base = new Date(dayStart(key));
		if (t.due_at != null) {
			const prev = new Date(t.due_at);
			base.setHours(prev.getHours(), prev.getMinutes());
		}
		selected = key;
		await updateTask(t.id, { due_at: base.getTime(), status: t.status === 'inbox' ? 'todo' : t.status });
	}

	let draft = $state('');
	async function addForDay() {
		const title = draft.trim();
		if (!title) return;
		draft = '';
		await createTask({ title, due_at: dayStart(selected), status: 'todo' });
	}

	const daySummary = $derived.by(() => {
		const parts = [];
		if (selectedEvents.length) parts.push(`${selectedEvents.length} ${selectedEvents.length === 1 ? 'event' : 'events'}`);
		if (selectedTasks.length) parts.push(`${selectedTasks.length} ${selectedTasks.length === 1 ? 'task' : 'tasks'}`);
		return parts.join(', ') || 'Nothing planned';
	});
</script>

<div class="page">
	<div class="main">
		<header class="page-h">
			<AppSwitcher current="calendar" size="lg" />
			<span class="vsep"></span>
			<span class="mo">{monthLabel}</span>
			<button class="ib" title="Previous month" onclick={() => shiftMonth(-1)} aria-label="Previous month">
				<span class="material-symbols-outlined">chevron_left</span>
			</button>
			<button class="ib" title="Next month" onclick={() => shiftMonth(1)} aria-label="Next month">
				<span class="material-symbols-outlined">chevron_right</span>
			</button>
			<button class="btn outline" onclick={goToday}>Today</button>
			<span class="sp"></span>
			{#each calendars as cal (cal.name)}
				{@const off = hidden.includes(cal.name)}
				<button
					class="cal"
					class:off
					style:--ev={cal.color}
					aria-pressed={!off}
					title="{off ? 'Show' : 'Hide'} {cal.name}"
					onclick={() => toggleCalendar(cal.name)}><i></i>{cal.name}</button
				>
			{/each}
			{#if calendarState === 'disconnected' || connectFailed}
				<button class="btn outline" onclick={() => void connect()}>
					<span class="material-symbols-outlined">add_link</span>Connect Google Calendar
				</button>
			{/if}
		</header>

		<div class="pane gridwrap">
		<div class="grid" role="grid" aria-label="Task calendar" style="--weeks: {cells.length / 7}" bind:clientHeight={gridH}>
			{#each WEEKDAYS as w (w)}
				<div class="dow">{w}</div>
			{/each}
			{#each cells as c, i (c.key)}
				{@const list = byDay.get(c.key) ?? []}
				{@const items = dayItems(c.key)}
				{@const shown = items.length > rowsFit ? rowsFit - 1 : items.length}
				<div
					class="day"
					class:out={!c.inMonth}
					class:wk={i % 7 >= 5}
					class:today={c.key === todayKey}
					class:sel={c.key === selected}
					class:drop={overDay === c.key}
					onclick={() => (selected = c.key)}
					onkeydown={(e) => {
						if (e.key === 'Enter' || e.key === ' ') selected = c.key;
					}}
					ondragover={(e) => {
						e.preventDefault();
						overDay = c.key;
					}}
					ondragleave={() => {
						if (overDay === c.key) overDay = null;
					}}
					ondrop={(e) => void dropOn(c.key, e)}
					role="gridcell"
					tabindex="0"
					aria-label="{new Date(c.y, c.m, c.d).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}, {list.length} tasks, {items.length - list.length} events"
				>
					<span class="dn">{c.d}</span>
					{#each items.slice(0, shown) as it (it.kind === 'task' ? it.t.id : it.e.id)}
						{#if it.kind === 'allDay'}
							<span class="ev bar" style:--ev={it.e.color} title="{it.e.title} ({it.e.calendar})">{it.e.title}</span>
						{:else if it.kind === 'event'}
							<span class="ev" style:--ev={it.e.color} title="{it.e.title} ({it.e.calendar})">
								<i class="dot"></i>
								<span class="tm">{eventStart(it.e) >= dayStart(c.key) ? shortTime(it.e.start) : ''}</span>
								<span class="t">{it.e.title}</span>
							</span>
						{:else}
							{@const t = it.t}
							<span
								class="ev task"
								style:--pc={tint(t)}
								class:over={isOverdue(t)}
								class:done={t.status === 'done'}
								title={t.title}
								draggable="true"
								ondragstart={(e) => dragStart(t, e)}
								ondragend={() => (dragId = null)}
								role="button"
								tabindex="-1"
								onclick={(e) => {
									e.stopPropagation();
									selected = c.key;
									openTask(t.id);
								}}
								onkeydown={() => {}}
							>
								<span class="material-symbols-outlined ic" class:fill={t.status === 'done'}>{statusIcon(t)}</span>
								<span class="tm">{dueTimeValue(t.due_at) ? shortTime(t.due_at!) : ''}</span>
								<span class="t">{t.title}</span>
							</span>
						{/if}
					{/each}
					{#if items.length > shown}
						<span class="more">{items.length - shown} more</span>
					{/if}
				</div>
			{/each}
		</div>
		</div>
		<PageFooter>
			<span>{undated.length} without a date</span>
			<span>{calendarNote}</span>
		</PageFooter>
	</div>

	<aside class="agenda" aria-label="Selected day">
		<div class="ag-head">
			<div class="big">{selectedLabel}</div>
			<div class="sub">{daySummary}</div>
		</div>
		<div class="ag-scroll">
			{#each selectedEvents as e (e.id)}
				<div class="ag-row g" style:--ev={e.color} title="Google Calendar event, read only">
					<span class="tm">
						{e.allDay ? 'All day' : eventStart(e) >= dayStart(selected) ? fmtTime(e.start) : 'Continued'}
					</span>
					<div>
						<div class="tt">{e.title}</div>
						<div class="src"><span class="material-symbols-outlined">event</span>{e.calendar}</div>
					</div>
				</div>
			{/each}
			{#each selectedTasks as t (t.id)}
				<div
					class="ag-row t"
					style:--pc={tint(t)}
					class:done={t.status === 'done'}
					class:over={isOverdue(t)}
					class:on={$openTaskId === t.id}
					onclick={(e) => {
						if ((e.target as HTMLElement).closest('button')) return;
						openTask(t.id);
					}}
					onkeydown={(e) => {
						if (e.key === 'Enter' && e.target === e.currentTarget) openTask(t.id);
					}}
					role="button"
					tabindex="0"
					draggable="true"
					ondragstart={(e) => dragStart(t, e)}
					ondragend={() => (dragId = null)}
				>
					<span class="tm">{dueTimeValue(t.due_at) ? fmtTime(t.due_at!) : 'Any time'}</span>
					<div>
						<div class="tt">{t.title}</div>
						<div class="src">
							<button
								class="st"
								title="Mark done"
								onclick={() => void updateTask(t.id, { status: t.status === 'done' ? 'todo' : 'done' })}
							>
								<span class="material-symbols-outlined" class:fill={t.status === 'done'}>{statusIcon(t)}</span>
							</button>
							{#if t.parent_id}<span class="ctx">{titles.get(t.parent_id)}</span>{/if}
							{#if t.project}<span class="ctx">{projectName(t.project)}</span>{/if}
							{#if t.priority !== 'none'}<span class="pri-{t.priority}">{t.priority}</span>{/if}
						</div>
					</div>
				</div>
			{/each}
			<div class="ag-add">
				<span class="material-symbols-outlined">add</span>
				<input
					placeholder="Add a task for this day"
					bind:value={draft}
					onkeydown={(e) => {
						if (e.key === 'Enter') void addForDay();
					}}
				/>
			</div>
			{#if undated.length > 0}
				<div class="ag-group">No date<span class="n">{undated.length}</span></div>
				<p class="hint">Drag one onto a day to schedule it.</p>
				{#each undated as t (t.id)}
					<div
						class="und"
						draggable="true"
						ondragstart={(e) => dragStart(t, e)}
						ondragend={() => (dragId = null)}
						onclick={() => openTask(t.id)}
						onkeydown={(e) => {
							if (e.key === 'Enter') openTask(t.id);
						}}
						role="button"
						tabindex="0"
					>
						<span class="material-symbols-outlined">drag_indicator</span>
						<span class="und-t">{t.title}</span>
					</div>
				{/each}
			{/if}
		</div>
	</aside>
</div>

<style>
	.page {
		flex: 1;
		min-height: 0;
		display: flex;
		gap: 10px;
	}
	.gridwrap {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}
	.main {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
	}
	.page-h {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 52px;
		padding: 0 6px 0 14px;
		flex-shrink: 0;
	}
	.vsep {
		width: 1px;
		height: 18px;
		background: var(--line-2);
		margin: 0 8px;
	}
	.mo {
		min-width: 150px;
		font: 600 var(--t-label) var(--font-ui);
		white-space: nowrap;
	}
	.sp {
		flex: 1;
	}
	.ib {
		display: grid;
		place-items: center;
		width: 30px;
		height: 30px;
		border: none;
		border-radius: var(--r-md);
		background: none;
		color: var(--text-3);
		cursor: pointer;
	}
	.ib:hover {
		background: var(--hover);
		color: var(--text);
	}
	.grid {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: repeat(7, minmax(0, 1fr));
		grid-template-rows: 38px repeat(var(--weeks), minmax(0, 1fr));
	}
	.dow {
		display: flex;
		align-items: center;
		padding: 0 12px;
		color: var(--text-3);
		font: 500 var(--t-caption) var(--font-ui);
		border-right: 1px solid var(--line);
		border-bottom: 1px solid var(--line);
	}
	.day {
		display: flex;
		flex-direction: column;
		gap: 3px;
		min-height: 0;
		padding: 8px 8px 6px;
		overflow: hidden;
		border-right: 1px solid var(--line);
		border-bottom: 1px solid var(--line);
		cursor: pointer;
		outline-offset: -2px;
	}
	.dow:nth-child(7n),
	.day:nth-child(7n) {
		border-right: 0;
	}
	.day.wk {
		background: rgba(0, 0, 0, 0.18);
	}
	.day:hover {
		background: var(--hover);
	}
	.day.sel {
		background: var(--press);
		box-shadow: inset 0 0 0 1px var(--line-3);
	}
	.day.drop {
		background: var(--accent-dim);
	}
	.dn {
		width: 24px;
		height: 24px;
		display: grid;
		place-items: center;
		margin: -2px 0 2px -2px;
		border-radius: 50%;
		color: var(--text-2);
		font-size: var(--fs);
		font-variant-numeric: tabular-nums;
	}
	.day.out .dn {
		color: var(--text-4);
	}
	.day.today .dn {
		background: #ededeb;
		color: #0b0b0b;
		font-weight: 600;
	}
	.ev {
		display: grid;
		grid-template-columns: 12px 34px minmax(0, 1fr);
		gap: 4px;
		align-items: center;
		height: 20px;
		padding: 0 4px;
		border-radius: var(--r-sm);
		color: var(--text);
		font-size: var(--fs-xs);
		line-height: 20px;
		flex-shrink: 0;
		--ev-c: var(--ev, var(--blue));
	}
	.ev .t,
	.ev.bar {
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.ev .tm {
		color: var(--text-3);
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.ev .dot {
		justify-self: center;
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--ev-c);
	}
	.ev .ic {
		justify-self: center;
		font-size: 14px;
		line-height: 1;
		color: var(--text-3);
	}
	.ev.bar {
		display: block;
		padding: 0 6px;
		background: color-mix(in srgb, var(--ev-c) 16%, #000);
		color: color-mix(in srgb, var(--ev-c) 55%, #fff);
	}
	.ev.task {
		cursor: pointer;
		background: color-mix(in srgb, var(--pc, transparent) 14%, transparent);
	}
	.ev.task:hover {
		background: color-mix(in srgb, var(--pc, var(--text-4)) 24%, transparent);
	}
	.ev.task.over,
	.ev.task.over .ic,
	.ev.task.over .tm {
		color: color-mix(in srgb, var(--red) 70%, var(--text-3));
	}
	.ev.task.done .t {
		color: var(--text-3);
		text-decoration: line-through;
	}
	.cal {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		height: 30px;
		padding: 0 8px;
		border: none;
		border-radius: var(--r-md);
		background: none;
		color: var(--text-2);
		font: var(--fs-sm) var(--font-ui);
		cursor: pointer;
		white-space: nowrap;
	}
	.cal i {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--ev, var(--blue));
		box-shadow: inset 0 0 0 1.5px var(--ev, var(--blue));
	}
	.cal:hover {
		background: var(--hover);
		color: var(--text);
	}
	.cal.off {
		color: var(--text-4);
	}
	.cal.off i {
		background: none;
	}
	.more {
		padding-left: 4px;
		color: var(--text-3);
		font-size: var(--fs-xs);
	}
	.agenda {
		width: 320px;
		flex-shrink: 0;
		margin: 10px 0;
		background: var(--raise);
		border-radius: var(--r-pane);
		box-shadow: inset 0 0 0 1px var(--rim);
		overflow: hidden;
		display: flex;
		flex-direction: column;
	}
	.ag-head {
		padding: 18px 18px 12px;
		border-bottom: 1px solid var(--line);
	}
	.big {
		font: 600 24px / 1.2 var(--font-ui);
		letter-spacing: -0.01em;
	}
	.ag-head .sub {
		margin-top: 4px;
		color: var(--text-3);
	}
	.ag-scroll {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding-bottom: 24px;
	}
	.ag-row {
		display: grid;
		grid-template-columns: 64px minmax(0, 1fr);
		gap: 10px;
		padding: 10px 18px;
		border-bottom: 1px solid var(--line);
		align-items: start;
	}
	.ag-row.g .src .material-symbols-outlined {
		color: var(--ev, var(--blue));
	}
	.ag-row.t {
		cursor: pointer;
		background: color-mix(in srgb, var(--pc, transparent) 10%, transparent);
	}
	.ag-row.t:hover {
		background: color-mix(in srgb, var(--pc, var(--text-4)) 18%, transparent);
	}
	.ag-row.t.on {
		background: var(--press);
	}
	.ag-row.t.over .tm {
		color: var(--red);
	}
	.ag-row .tm {
		padding-top: 2px;
		color: var(--text-3);
		font-size: var(--fs-sm);
	}
	.tt {
		color: var(--text);
	}
	.ag-row.done .tt {
		color: var(--text-3);
		text-decoration: line-through;
	}
	.src {
		display: flex;
		align-items: center;
		gap: 6px;
		margin-top: 3px;
		color: var(--text-3);
		font-size: var(--fs-xs);
	}
	.src .material-symbols-outlined {
		font-size: 15px;
	}
	.ctx {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.st {
		display: grid;
		place-items: center;
		border: none;
		background: none;
		padding: 0;
		color: var(--text-3);
		cursor: pointer;
	}
	.st:hover {
		color: var(--accent);
	}
	.ag-row.done .st {
		color: var(--green);
	}
	.pri-urgent {
		color: var(--red);
	}
	.pri-high {
		color: var(--orange);
	}
	.pri-medium {
		color: var(--yellow);
	}
	.pri-low {
		color: var(--blue);
	}
	.ag-add {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 42px;
		padding: 0 18px;
		color: var(--text-3);
		border-bottom: 1px solid var(--line);
	}
	.ag-add input {
		flex: 1;
		border: none;
		outline: none;
		background: none;
		color: var(--text);
		font: var(--fs) var(--font-ui);
	}
	.ag-add input::placeholder {
		color: var(--text-3);
	}
	.ag-group {
		display: flex;
		gap: 8px;
		padding: 18px 18px 2px;
		font-weight: 600;
		font-size: var(--fs-sm);
	}
	.ag-group .n {
		color: var(--text-3);
		font-weight: 400;
	}
	.hint {
		margin: 0;
		padding: 0 18px 8px;
		color: var(--text-3);
		font-size: var(--fs-xs);
	}
	.und {
		display: flex;
		align-items: center;
		gap: 6px;
		margin: 0 10px;
		padding: 6px 8px 6px 4px;
		border-radius: var(--r);
		color: var(--text-2);
		cursor: grab;
	}
	.und:hover {
		background: var(--raise);
		color: var(--text);
	}
	.und .material-symbols-outlined {
		font-size: 17px;
		color: var(--text-4);
	}
	.und-t {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
