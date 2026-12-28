// What a serial box shows when a fresh copy of the customer comes back from
// the server (a save, or a background answer that lands while someone types):
// what is being typed stays, unless the saved value itself changed.
//   typed  - the text in the box now
//   before - the saved value the box was showing until now
//   now    - the saved value in the fresh copy
export function keepTyped(typed, before, now) {
  const [t, b, n] = [typed || '', before || '', now || '']
  return t !== b && n === b ? t : n
}
