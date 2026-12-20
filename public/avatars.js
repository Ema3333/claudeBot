// Avatar geometrici con una faccia minimal (solo occhi).
// Un avatar si salva come stringa: "avatar:<forma>:<colore hex>:<occhi>", es. "avatar:circle:c6f432:dots".

const EYE = '#0b0b0c';

// Ogni forma: disegno SVG (viewBox 0 0 100 100) e posizione degli occhi (y e distanza dal centro).
export const SHAPES = {
  circle: { label: 'Cerchio', eyes: { y: 48, dx: 14 }, draw: (c) => `<circle cx="50" cy="50" r="45" fill="${c}"/>` },
  squircle: { label: 'Tondo quadrato', eyes: { y: 48, dx: 14 }, draw: (c) => `<rect x="6" y="6" width="88" height="88" rx="32" fill="${c}"/>` },
  square: { label: 'Quadrato', eyes: { y: 48, dx: 14 }, draw: (c) => `<rect x="9" y="9" width="82" height="82" rx="14" fill="${c}"/>` },
  pill: { label: 'Capsula', eyes: { y: 50, dx: 16 }, draw: (c) => `<rect x="4" y="22" width="92" height="56" rx="28" fill="${c}"/>` },
  hexagon: {
    label: 'Esagono',
    eyes: { y: 49, dx: 14 },
    draw: (c) => `<polygon points="50,9 86,30 86,70 50,91 14,70 14,30" fill="${c}" stroke="${c}" stroke-width="10" stroke-linejoin="round"/>`,
  },
  triangle: {
    label: 'Triangolo',
    eyes: { y: 64, dx: 11 },
    draw: (c) => `<polygon points="50,14 90,84 10,84" fill="${c}" stroke="${c}" stroke-width="14" stroke-linejoin="round"/>`,
  },
  diamond: {
    label: 'Rombo',
    eyes: { y: 50, dx: 12 },
    draw: (c) => `<polygon points="50,9 91,50 50,91 9,50" fill="${c}" stroke="${c}" stroke-width="12" stroke-linejoin="round"/>`,
  },
  arch: {
    label: 'Arco',
    eyes: { y: 52, dx: 14 },
    draw: (c) => `<path d="M14 90V48a36 36 0 0 1 72 0v42z" fill="${c}" stroke="${c}" stroke-width="8" stroke-linejoin="round"/>`,
  },
  flower: {
    label: 'Fiore',
    eyes: { y: 50, dx: 11 },
    draw: (c) =>
      `<g fill="${c}"><circle cx="50" cy="28" r="22"/><circle cx="72" cy="50" r="22"/><circle cx="50" cy="72" r="22"/><circle cx="28" cy="50" r="22"/><circle cx="50" cy="50" r="24"/></g>`,
  },
};

export const COLORS = ['f4f4f5', 'c6f432', '4ade80', '5eead4', '6cc6ff', 'a78bfa', 'ff6b9a', 'ff6b5b', 'ffb02e', 'ffe14d', '9ca3af'];

const line = (d) => `<path d="${d}" fill="none" stroke="${EYE}" stroke-width="5" stroke-linecap="round"/>`;

// Ogni stile di occhi: funzione che disegna un occhio in (x, y); "single" = un occhio solo al centro.
export const EYES = {
  dots: { label: 'Punti', draw: (x, y) => `<circle cx="${x}" cy="${y}" r="6.5" fill="${EYE}"/>` },
  ovals: { label: 'Ovali', draw: (x, y) => `<ellipse cx="${x}" cy="${y}" rx="5.5" ry="9" fill="${EYE}"/>` },
  big: { label: 'Grandi', draw: (x, y) => `<circle cx="${x}" cy="${y}" r="9.5" fill="${EYE}"/><circle cx="${x + 3}" cy="${y - 3}" r="2.6" fill="#fff"/>` },
  bars: { label: 'Barre', draw: (x, y) => `<rect x="${x - 3}" y="${y - 9}" width="6" height="18" rx="3" fill="${EYE}"/>` },
  square: { label: 'Quadrati', draw: (x, y) => `<rect x="${x - 6}" y="${y - 6}" width="12" height="12" rx="2.5" fill="${EYE}"/>` },
  happy: { label: 'Felici', draw: (x, y) => line(`M${x - 7} ${y + 3}Q${x} ${y - 8} ${x + 7} ${y + 3}`) },
  sleepy: { label: 'Assonnati', draw: (x, y) => line(`M${x - 7} ${y - 2}Q${x} ${y + 7} ${x + 7} ${y - 2}`) },
  flat: { label: 'Linee', draw: (x, y) => line(`M${x - 7} ${y}H${x + 7}`) },
  wink: {
    label: 'Occhiolino',
    pair: (l, r, y) => `<circle cx="${l}" cy="${y}" r="6.5" fill="${EYE}"/>${line(`M${r - 7} ${y + 3}Q${r} ${y - 8} ${r + 7} ${y + 3}`)}`,
  },
  single: { label: 'Ciclope', single: true, draw: (x, y) => `<circle cx="${x}" cy="${y}" r="10" fill="${EYE}"/><circle cx="${x + 3.5}" cy="${y - 3.5}" r="2.8" fill="#fff"/>` },
};

export const isAvatar = (icon) => typeof icon === 'string' && icon.startsWith('avatar:');

export function parseAvatar(icon) {
  const [, shape, color, eyes] = String(icon).split(':');
  return {
    shape: SHAPES[shape] ? shape : 'circle',
    color: /^[0-9a-f]{6}$/i.test(color || '') ? color.toLowerCase() : COLORS[0],
    eyes: EYES[eyes] ? eyes : 'dots',
  };
}

export const avatarString = ({ shape, color, eyes }) => `avatar:${shape}:${color}:${eyes}`;

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
export const randomAvatar = () =>
  avatarString({ shape: pick(Object.keys(SHAPES)), color: pick(COLORS), eyes: pick(['dots', 'dots', 'ovals', 'big', 'bars', 'happy', 'square']) });

export function avatarSvg(icon) {
  const { shape, color, eyes } = parseAvatar(icon);
  const s = SHAPES[shape];
  const e = EYES[eyes];
  const { y, dx } = s.eyes;
  const face = e.single ? e.draw(50, y) : e.pair ? e.pair(50 - dx, 50 + dx, y) : e.draw(50 - dx, y) + e.draw(50 + dx, y);
  return `<svg class="face" viewBox="0 0 100 100" aria-hidden="true">${s.draw(`#${color}`)}${face}</svg>`;
}
