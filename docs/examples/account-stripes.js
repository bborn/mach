// Save as account-stripes.js and enable it in Customize.
export default function mount(mach) {
  const rows = new Map()
  let colors = new Map()
  mach.style(`
    [data-mach="thread-row"] { position: relative }
    [data-account-stripe] { position: absolute; left: 0; top: 7px; bottom: 7px; width: 3px; border-radius: 2px; pointer-events: none }
  `)
  mach.watch("accounts", accounts => {
    colors = new Map(accounts.map(account => [account.id, account.color]))
    for (const [stripe, id] of rows) stripe.style.background = colors.get(id) || ""
  })
  mach.slot("thread-row", (root, thread, signal) => {
    const stripe = document.createElement("span")
    stripe.dataset.accountStripe = ""
    stripe.style.background = colors.get(thread.accountId) || ""
    rows.set(stripe, thread.accountId)
    signal.addEventListener("abort", () => rows.delete(stripe), { once: true })
    root.append(stripe)
  })
}
