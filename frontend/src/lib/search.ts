/**
 * Text as a search compares it: without accents or case, so "nunez" finds
 * "Núñez" and "guemes" finds "Güemes".
 */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}
