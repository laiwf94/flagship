import type { WriteAccess } from '../writeAccess';
import { writersOf } from '../writeAccess';
import { Icon } from './icons';

/**
 * Says why controls are missing where the user is below the environment's
 * write role, and what they can do instead.
 */
export function WriteRoleNote({
  access,
  envName,
  what,
}: {
  access: WriteAccess;
  envName: string;
  /** What only the write role may change here, like "Scheduled changes". */
  what: string;
}) {
  return (
    <div className="banner banner-info" role="status">
      <Icon name="lock" />
      <p>
        Only {writersOf(access.writeRole)} change {envName} directly. {what} here are theirs to
        make; propose targeting changes on the Targeting tab instead.
      </p>
    </div>
  );
}
