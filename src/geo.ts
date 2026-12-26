export type Point = { lat: number; lng: number };

// Starting guesses. Change them here if real deliveries turn out faster or slower.
/** Roads are longer than a straight line. */
const ROAD_FACTOR = 1.3;
const SPEED_KM_PER_HOUR = 20;

/** Straight-line distance over the Earth's surface (haversine). */
export function distanceKm(a: Point, b: Point): number {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const h =
    Math.sin(radians(b.lat - a.lat) / 2) ** 2 +
    Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(radians(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Delivery time is a dish's prep time plus this. */
export function travelMinutes(from: Point, to: Point): number {
  return Math.ceil(((distanceKm(from, to) * ROAD_FACTOR) / SPEED_KM_PER_HOUR) * 60);
}
