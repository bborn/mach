// A personal Mach mod. Save as upcoming-calendar-events.js and enable in Customize.
export default function mount(mach) {
  const sidebar = document.querySelector('[data-mach="mail-sidebar-footer"]')
  if (!sidebar) throw new Error("Update Mach to use the calendar sidebar mod.")

  const panel = document.createElement("details")
  panel.open = true
  panel.dataset.upcomingCalendar = ""
  const heading = document.createElement("summary")
  heading.textContent = "Upcoming"
  const list = document.createElement("ol")
  panel.append(heading, list)
  mach.style(`
    [data-upcoming-calendar] { border-top: 1px solid var(--border); padding: 10px 14px }
    [data-upcoming-calendar] summary { cursor: pointer; font-size: 13px; font-weight: 550 }
    [data-upcoming-calendar] summary::marker { color: var(--muted-foreground) }
    [data-upcoming-calendar] ol { margin: 8px 0 0; padding: 0; list-style: none; font-size: 12px }
    [data-upcoming-calendar] li { border-left: 2px solid var(--accent); padding-left: 9px; margin: 12px 0; overflow-wrap: anywhere }
    [data-upcoming-calendar] time { display: block; font-size: 11px; color: var(--muted-foreground) }
  `)

  const day = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" })
  const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
  let events = []
  let timer
  function render() {
    clearTimeout(timer)
    const now = Date.now()
    const next = events.filter(event => event.start > now).slice(0, 5)
    list.replaceChildren()
    if (!next.length) list.textContent = "No upcoming events"
    for (const event of next) {
      const row = document.createElement("li")
      if (event.color) row.style.borderLeftColor = event.color
      const time = document.createElement("time")
      time.dateTime = new Date(event.start).toISOString()
      time.textContent = day.format(event.start) + " · " + clock.format(event.start)
      row.append(time, event.title || "Busy")
      list.append(row)
    }
    if (next.length) {
      const delay = next[0].start - now
      timer = setTimeout(render, Math.min(delay, 2_147_483_647))
    }
  }

  mach.onCalendarEvents(rows => {
    const seen = new Set()
    events = rows.filter(event => {
      if (event.allDay || event.rsvp === "declined") return false
      const key = JSON.stringify([event.title, event.start, event.end])
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }).sort((a, b) => a.start - b.start)
    render()
  })
  document.addEventListener("visibilitychange", render, { signal: mach.signal })
  sidebar.append(panel)
  return () => {
    clearTimeout(timer)
    panel.remove()
  }
}
