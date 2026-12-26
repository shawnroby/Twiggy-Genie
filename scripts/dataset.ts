import { readFile } from "node:fs/promises";
import { parse } from "csv-parse/sync";

const folder = new URL("../db/data/", import.meta.url);

/** City centres. These are not in the dataset. They are approximate public coordinates. */
export const cities = [
  { name: "Bengaluru", lat: 12.9716, lng: 77.5946 },
  { name: "Mumbai", lat: 19.076, lng: 72.8777 },
  { name: "Delhi", lat: 28.6139, lng: 77.209 },
  { name: "Hyderabad", lat: 17.385, lng: 78.4867 },
  { name: "Chennai", lat: 13.0827, lng: 80.2707 },
  { name: "Pune", lat: 18.5204, lng: 73.8567 },
];

type Row = Record<string, string>;

async function readCsv(file: string): Promise<Row[]> {
  return parse(await readFile(new URL(file, folder)), { columns: true, bom: true, skip_empty_lines: true });
}

function text(row: Row, column: string): string {
  const value = row[column]?.trim();
  if (!value) throw new Error(`${row.id ?? "A row"}: "${column}" is missing`);
  return value;
}

function number(row: Row, column: string): number {
  const value = Number(text(row, column));
  if (!Number.isFinite(value)) throw new Error(`${row.id}: "${column}" is not a number`);
  return value;
}

function boolean(row: Row, column: string): boolean {
  const value = text(row, column).toLowerCase();
  if (value !== "true" && value !== "false") throw new Error(`${row.id}: "${column}" is not true or false`);
  return value === "true";
}

function id(row: Row, pattern: RegExp): string {
  const value = text(row, "id");
  if (!pattern.test(value)) throw new Error(`Unexpected id: ${value}`);
  return value;
}

function hours(row: Row): { opens_at: string; closes_at: string } {
  const match = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(text(row, "open_hours"));
  if (!match) throw new Error(`${row.id}: "open_hours" is not like 10:00-23:00`);
  return { opens_at: match[1]!, closes_at: match[2]! };
}

/** An empty cell means no listed allergens. A missing column means unknown, so it is an error here. */
function allergens(row: Row): string[] {
  if (row.allergens === undefined) throw new Error(`${row.id}: "allergens" column is missing`);
  return row.allergens.split(";").map((name) => name.trim()).filter(Boolean);
}

function assertUniqueIds(rows: { id: string }[], file: string): void {
  if (new Set(rows.map((row) => row.id)).size !== rows.length) throw new Error(`${file} has a repeated id`);
}

export async function readDataset() {
  const restaurants = (await readCsv("restaurants.csv")).map((row) => ({
    id: id(row, /^R\d{3}$/),
    name: text(row, "name"),
    city: text(row, "city"),
    cuisine: text(row, "cuisine"),
    description: text(row, "description"),
    lat: number(row, "lat"),
    lng: number(row, "lng"),
    rating: number(row, "rating"),
    ...hours(row),
    is_open: boolean(row, "is_open"),
    price_band: number(row, "price_band"),
  }));

  const dishes = (await readCsv("dishes.csv")).map((row) => ({
    id: id(row, /^D\d{4}$/),
    restaurant_id: text(row, "restaurant_id"),
    name: text(row, "name"),
    veg_type: text(row, "veg_type"),
    jain_friendly: boolean(row, "jain_friendly"),
    spice_level: number(row, "spice_level"),
    allergens: allergens(row),
    price_paise: Math.round(number(row, "price") * 100),
    prep_minutes: number(row, "prep_minutes"),
    rating: number(row, "rating"),
  }));

  assertUniqueIds(restaurants, "restaurants.csv");
  assertUniqueIds(dishes, "dishes.csv");
  return { restaurants, dishes };
}
