/**
 * Storage locations configured inside one another, such as LOCAL_STORAGE_PATHS=/data,/data/sub.
 * Deleting a folder through the outer one must not take another location with it.
 */
import { promises as fs } from 'fs';
import path from 'path';

/** A location's path with links resolved, or as written if it cannot be resolved */
const resolved = (location: string): Promise<string> => fs.realpath(location).catch(() => path.resolve(location));

const isWithin = (child: string, parent: string): boolean => {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/**
 * @param folder - Resolved absolute path of a folder
 * @returns the index of the first location that the folder is or contains, or -1
 */
export async function findLocationIn(folder: string, locations: string[]): Promise<number> {
  const paths = await Promise.all(locations.map(resolved));
  return paths.findIndex((location) => isWithin(location, folder));
}

/** Each pair of locations of which one is inside, or the same as, the other */
export async function findNestedLocations(locations: string[]): Promise<{ outer: string; inner: string }[]> {
  const paths = await Promise.all(locations.map(resolved));
  const pairs: { outer: string; inner: string }[] = [];
  paths.forEach((first, i) => {
    paths.slice(i + 1).forEach((second, offset) => {
      const j = i + 1 + offset;
      if (isWithin(second, first)) pairs.push({ outer: locations[i], inner: locations[j] });
      else if (isWithin(first, second)) pairs.push({ outer: locations[j], inner: locations[i] });
    });
  });
  return pairs;
}
