import { realpathSync } from 'fs';
import path from 'path';
import { getLocalStoragePaths } from './config';

/** For messages: a location that is a link is named as it is configured, not by where it leads */
export function asConfigured(message: string): string {
  let result = message;
  try {
    for (const configured of getLocalStoragePaths()) {
      const base = path.resolve(configured);
      let real: string;
      try {
        real = realpathSync(base);
      } catch (_error) {
        continue;
      }
      if (real !== base && real !== path.sep) {
        const whole = new RegExp(`${real.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[/'"\\s:),])`, 'g');
        result = result.replace(whole, () => base);
      }
    }
  } catch (_error) {
    // The message is then left as it is
  }
  return result;
}
