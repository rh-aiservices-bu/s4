/**
 * Storage locations configured inside one another, such as LOCAL_STORAGE_PATHS=/data,/data/sub.
 * Deleting a folder through the outer one must not take another location with it.
 */
import { promises as fs } from 'fs';
import path from 'path';

/**
 * The ways a location lies on the disk: where its configured path is, with the folders above
 * it resolved, and where that leads. They differ if the location itself is a link, and both
 * must survive. A path that cannot be resolved is taken as written
 */
const placesOf = async (location: string): Promise<string[]> => {
  const written = path.resolve(location);
  const resolve = (target: string) => fs.realpath(target).catch(() => target);
  return [path.join(await resolve(path.dirname(written)), path.basename(written)), await resolve(written)];
};

const isWithin = (child: string, parent: string): boolean => {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/**
 * @param folder - Resolved absolute path of a folder
 * @returns the index of the first location that the folder is or contains, or -1
 */
export async function findLocationIn(folder: string, locations: string[]): Promise<number> {
  const places = await Promise.all(locations.map(placesOf));
  return places.findIndex((location) => location.some((place) => isWithin(place, folder)));
}

/** Each pair of locations of which one is inside, or the same as, the other */
export async function findNestedLocations(locations: string[]): Promise<{ outer: string; inner: string }[]> {
  const places = await Promise.all(locations.map(placesOf));
  // Whether the location at `inner` lies in the folder that the one at `outer` leads to
  const holds = (outer: number, inner: number) => places[inner].some((place) => isWithin(place, places[outer][1]));
  const pairs: { outer: string; inner: string }[] = [];
  for (let i = 0; i < locations.length; i++) {
    for (let j = i + 1; j < locations.length; j++) {
      if (holds(i, j)) pairs.push({ outer: locations[i], inner: locations[j] });
      else if (holds(j, i)) pairs.push({ outer: locations[j], inner: locations[i] });
    }
  }
  return pairs;
}
