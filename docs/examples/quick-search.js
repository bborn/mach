// Save as quick-search.js and enable it in Customize.
export default function mount(mach) {
  const searches = [
    ["Unread", "in:inbox is:unread", "alt+u"],
    ["Files", "has:attachment", "alt+f"],
    ["Starred", "is:starred", "alt+s"],
  ]
  mach.style(`
    [data-quick-search] { display: flex; gap: 5px; padding: 7px 12px; border-bottom: 1px solid var(--border) }
    [data-quick-search] button { flex: 1; border: 1px solid var(--border); background: var(--surface); border-radius: 6px; padding: 4px; font-size: 12px }
    [data-quick-search] button:hover { color: var(--accent) }
  `)
  const root = document.querySelector('[data-mach="thread-list-header"]')
  if (!root) throw new Error("Open Mail to use Quick search")
  const bar = document.createElement("div")
  bar.dataset.quickSearch = ""
  for (const [label, query, keys] of searches) {
    const run = () => mach.search(query)
    const button = document.createElement("button")
    button.textContent = label
    button.title = query + " (" + keys + ")"
    button.addEventListener("click", run, { signal: mach.signal })
    bar.append(button)
    mach.command("Find " + label.toLowerCase() + " mail", run, keys)
  }
  root.after(bar)
  return () => bar.remove()
}
