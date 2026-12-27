// Turning a camera shot upright (components/FullScreenCamera.jsx).

// How far (0 / 90 / 180 / 270, clockwise) the picture must be turned to stand
// upright. x, y = gravity along the phone's screen (portrait held upright: 0,
// +9.8), screenAngle = how far the page itself has already turned. 0 when the
// phone lies flat (gravity says nothing) or is held between two sides.
export function uprightTurn(x, y, screenAngle = 0) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.hypot(x, y) < 5) return 0
  const held = (Math.atan2(x, y) * 180) / Math.PI
  const side = Math.round(held / 90) * 90
  if (Math.abs(held - side) > 30) return 0
  return (((screenAngle - side) % 360) + 360) % 360
}

export function turnCanvas(src, deg) {
  if (!deg) return src
  const c = document.createElement('canvas')
  const side = deg % 180 !== 0
  c.width = side ? src.height : src.width
  c.height = side ? src.width : src.height
  const g = c.getContext('2d')
  g.translate(c.width / 2, c.height / 2)
  g.rotate((deg * Math.PI) / 180)
  g.drawImage(src, -src.width / 2, -src.height / 2)
  return c
}
