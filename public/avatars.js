// Geometric avatars with a minimal face (two dot eyes).
// An avatar is saved as a string: "avatar:<shape>:<hex color>:dots", e.g. "avatar:circle:c6f432:dots".

const EYE = '#0b0b0c';

// Each shape: SVG drawing (viewBox 0 0 100 100) and eye position (y and distance from the center).
export const SHAPES = {
  circle: { label: 'Circle', eyes: { y: 48, dx: 14 }, draw: (c) => `<circle cx="50" cy="50" r="45" fill="${c}"/>` },
  squircle: { label: 'Squircle', eyes: { y: 48, dx: 14 }, draw: (c) => `<rect x="6" y="6" width="88" height="88" rx="32" fill="${c}"/>` },
  square: { label: 'Square', eyes: { y: 48, dx: 14 }, draw: (c) => `<rect x="9" y="9" width="82" height="82" rx="14" fill="${c}"/>` },
  pill: { label: 'Pill', eyes: { y: 50, dx: 16 }, draw: (c) => `<rect x="4" y="22" width="92" height="56" rx="28" fill="${c}"/>` },
  hexagon: {
    label: 'Hexagon',
    eyes: { y: 49, dx: 14 },
    draw: (c) => `<polygon points="50,9 86,30 86,70 50,91 14,70 14,30" fill="${c}" stroke="${c}" stroke-width="10" stroke-linejoin="round"/>`,
  },
  triangle: {
    label: 'Triangle',
    eyes: { y: 64, dx: 11 },
    draw: (c) => `<polygon points="50,14 90,84 10,84" fill="${c}" stroke="${c}" stroke-width="14" stroke-linejoin="round"/>`,
  },
  diamond: {
    label: 'Diamond',
    eyes: { y: 50, dx: 12 },
    draw: (c) => `<polygon points="50,9 91,50 50,91 9,50" fill="${c}" stroke="${c}" stroke-width="12" stroke-linejoin="round"/>`,
  },
  arch: {
    label: 'Arch',
    eyes: { y: 52, dx: 14 },
    draw: (c) => `<path d="M14 90V48a36 36 0 0 1 72 0v42z" fill="${c}" stroke="${c}" stroke-width="8" stroke-linejoin="round"/>`,
  },
  flower: {
    label: 'Flower',
    eyes: { y: 50, dx: 11 },
    draw: (c) =>
      `<g fill="${c}"><circle cx="50" cy="28" r="22"/><circle cx="72" cy="50" r="22"/><circle cx="50" cy="72" r="22"/><circle cx="28" cy="50" r="22"/><circle cx="50" cy="50" r="24"/></g>`,
  },
};

export const COLORS = ['f4f4f5', 'c6f432', '4ade80', '5eead4', '6cc6ff', 'a78bfa', 'ff6b9a', 'ff6b5b', 'ffb02e', 'ffe14d', '9ca3af'];

// Fixed eyes: two dots (the original style). Strings saved with other eyes are drawn this way.
const eye = (x, y) => `<circle cx="${x}" cy="${y}" r="6.5" fill="${EYE}"/>`;

export const isAvatar = (icon) => typeof icon === 'string' && icon.startsWith('avatar:');

export function parseAvatar(icon) {
  const [, shape, color] = String(icon).split(':');
  return {
    shape: SHAPES[shape] ? shape : 'circle',
    color: /^[0-9a-f]{6}$/i.test(color || '') ? color.toLowerCase() : COLORS[0],
  };
}

export const avatarString = ({ shape, color }) => `avatar:${shape}:${color}:dots`;

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
export const randomAvatar = () => avatarString({ shape: pick(Object.keys(SHAPES)), color: pick(COLORS) });

export function avatarSvg(icon) {
  const { shape, color } = parseAvatar(icon);
  const s = SHAPES[shape];
  const { y, dx } = s.eyes;
  const face = eye(50 - dx, y) + eye(50 + dx, y);
  return `<svg class="face" viewBox="0 0 100 100" aria-hidden="true">${s.draw(`#${color}`)}${face}</svg>`;
}
