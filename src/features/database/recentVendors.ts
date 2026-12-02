import { vendorById, type DbVendor } from "./vendors";

export const RECENT_DATABASE_VENDORS_KEY = "openidea.database.recentVendors.v1";

export const MAX_RECENT_VENDORS = 5;

/** Recently added data source types, newest first. */
export function readRecentVendors(): DbVendor[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RECENT_DATABASE_VENDORS_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const vendors: DbVendor[] = [];
    for (const item of value) {
      if (typeof item !== "string" || seen.has(item)) continue;
      const vendor = vendorById(item);
      if (!vendor) continue;
      seen.add(item);
      vendors.push(vendor);
      if (vendors.length >= MAX_RECENT_VENDORS) break;
    }
    return vendors;
  } catch {
    return [];
  }
}

export function rememberRecentVendor(id: string) {
  if (!vendorById(id)) return;
  const next = [
    id,
    ...readRecentVendors()
      .map((vendor) => vendor.id)
      .filter((recent) => recent !== id),
  ].slice(0, MAX_RECENT_VENDORS);
  try {
    localStorage.setItem(RECENT_DATABASE_VENDORS_KEY, JSON.stringify(next));
  } catch {
    // Storage can be unavailable in a restricted WebView.
  }
}
