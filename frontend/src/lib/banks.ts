/**
 * The institution behind a CLABE: its first three digits are the receiving
 * participant's code in Banxico's SPEI catalog (the last three digits of the
 * five-digit institution key, "40012" for BBVA México, "90646" for STP).
 *
 * A short catalog of the banks and payment institutions retail clients use;
 * any other valid code still links (the backend accepts every CLABE whose
 * check digit is right) and shows as "Bank 123". The names match the
 * backend's own short catalog (backend/src/patrimonio/vinculadas.rs) where
 * both have one.
 *
 * Pure functions, so `node --test` runs them.
 */

const INSTITUTIONS: Readonly<Record<string, string>> = {
  "002": "Banamex",
  "006": "Bancomext",
  "009": "Banobras",
  "012": "BBVA México",
  "014": "Santander",
  "019": "Banjército",
  "021": "HSBC",
  "030": "BanBajío",
  "036": "Inbursa",
  "042": "Mifel",
  "044": "Scotiabank",
  "058": "Banregio",
  "059": "Invex",
  "060": "Bansi",
  "062": "Afirme",
  "072": "Banorte",
  "106": "Bank of America",
  "108": "MUFG Bank",
  "110": "J.P. Morgan",
  "112": "Banco Monex",
  "113": "Ve por Más",
  "127": "Banco Azteca",
  "128": "Autofin",
  "130": "Compartamos",
  "132": "Multiva",
  "133": "Actinver",
  "135": "Nafin",
  "136": "Intercam Banco",
  "137": "BanCoppel",
  "140": "Consubanco",
  "141": "Volkswagen Bank",
  "143": "CIBanco",
  "145": "Banco Base",
  "147": "Bankaool",
  "148": "PagaTodo",
  "150": "Banco Inmobiliario Mexicano",
  "151": "Dondé Banco",
  "152": "Bancrea",
  "155": "ICBC",
  "156": "Sabadell",
  "157": "Shinhan",
  "158": "Mizuho",
  "159": "Bank of China",
  "160": "Banco S3",
  "166": "Banco del Bienestar",
  "168": "Hipotecaria Federal",
  "600": "Monex",
  "601": "GBM",
  "638": "Nu México",
  "646": "STP",
  "684": "Transfer",
  "710": "NVIO",
  "721": "albo",
  "722": "Mercado Pago",
  "728": "Spin by OXXO",
};

/** The institution's name for a 3-digit code ("012" → "BBVA México"); null when the catalog does not have it. */
export function institutionName(code: string): string | null {
  return /^\d{3}$/.test(code) ? (INSTITUTIONS[code] ?? null) : null;
}

/** The catalog, by name, to choose from. */
export function institutions(): { code: string; name: string }[] {
  return Object.entries(INSTITUTIONS)
    .map(([code, name]) => ({ code, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
