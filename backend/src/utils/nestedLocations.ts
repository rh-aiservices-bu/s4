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

/**
 * Every entry that is passed through to reach a location, links included, each named by the
 * resolved folder that holds it. Removing any of them makes the location unreachable. What
 * cannot be resolved is taken as written
 */
const entriesOnTheWayTo = async (location: string): Promise<string[]> => {
  const written = path.resolve(location);
  const pending = written.split(path.sep).filter(Boolean);
  const entries: string[] = [];
  let current = path.parse(written).root;
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === '.') continue;
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    entries.push(next);
    let target: string;
    try {
      if (!(await fs.lstat(next)).isSymbolicLink() || ++links > 40) {
        current = next;
        continue;
      }
      target = await fs.readlink(next);
    } catch (_error) {
      entries.push(path.join(next, ...pending));
      break;
    }
    if (path.isAbsolute(target)) current = path.parse(target).root;
    pending.unshift(...target.split(path.sep).filter(Boolean));
  }
  return entries;
};

const isWithin = (child: string, parent: string): boolean => {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/**
 * @param entry - Absolute path of a folder or a link, the folders above it resolved
 * @returns the index of the first location that needs the entry: one that it is or contains, or
 *   that is reached through it. -1 if there is none
 */
export async function findLocationIn(entry: string, locations: string[]): Promise<number> {
  const ways = await Promise.all(locations.map(entriesOnTheWayTo));
  return ways.findIndex((way) => way.some((place) => isWithin(place, entry)));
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
