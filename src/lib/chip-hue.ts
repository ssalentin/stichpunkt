export const CHIP_HUES = 8;

/** Deterministic palette slot (0..7) for select options, tags and folder badges. */
export function chipHue(label: string): number {
	let h = 2166136261;
	const s = label.trim().toLowerCase();
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619) >>> 0;
	}
	return h % CHIP_HUES;
}
