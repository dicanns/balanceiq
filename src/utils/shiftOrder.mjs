// The shifts of a day, in the order they are worked. One list for the screen
// (src/services/shiftKeys.js) and for the main process, which needs the shift
// before a given one to find the float it opened with.
export const SHIFT_KEYS = ['dawn', 'morning', 'afternoon', 'evening', 'night', 'final'];

export function shiftBefore(shiftKey) {
  const idx = SHIFT_KEYS.indexOf(shiftKey);
  return idx <= 0 ? null : SHIFT_KEYS[idx - 1];
}
