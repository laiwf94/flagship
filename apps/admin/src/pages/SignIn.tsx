import { useEffect, useState, type SyntheticEvent } from 'react';
import { Navigate, useSearchParams } from 'react-router';
import { api, ApiError } from '../api';
import { Icon } from '../components/icons';
import { Button, Field } from '../components/ui';
import { useSession } from '../session';

/** Only same-site paths are honoured, so ?next= can't send people elsewhere. */
function safeNext(next: string | null): string {
  return next !== null && next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

/**
 * Why single sign-on sent the browser back here: the server's `?sso_error=`
 * reasons, said for the person signing in. The detail is in the server log.
 */
export function ssoErrorMessage(reason: string | null): string | undefined {
  switch (reason) {
    case null:
      return undefined;
    case 'state':
      return 'Single sign-on took too long or was started in another browser. Try again.';
    case 'denied':
      return 'Single sign-on was cancelled or refused by your provider.';
    case 'email':
      return 'Your provider did not give a verified email address, so you can’t be signed in.';
    case 'no_role':
      return 'Your account isn’t in a group that has access. Ask an admin to grant it.';
    case 'disabled':
      return 'This account is disabled. Ask an admin to enable it.';
    case 'conflict':
      return 'Another account already uses your email address. Ask an admin to resolve it.';
    case 'unavailable':
      return 'Your single sign-on provider can’t be reached. Try again in a few minutes.';
    default:
      return 'Single sign-on failed. Try again, or ask an admin to check the server log.';
  }
}

type SsoOption = { name: string; loginPath: string } | null;

export function SignIn() {
  const { user, signIn } = useSession();
  const [params] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(() =>
    ssoErrorMessage(params.get('sso_error')),
  );
  const [sso, setSso] = useState<SsoOption>(null);

  useEffect(() => {
    let live = true;
    // Without the options (an older server, or none reachable) the page
    // offers passwords alone, which always work.
    api.signInOptions().then(
      (options) => {
        if (live) setSso(options.sso);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  const next = safeNext(params.get('next'));
  if (user !== null) return <Navigate to={next} replace />;

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (email.trim() === '' || password === '') {
      setError('Enter your email and password.');
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await signIn(email.trim(), password);
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === 'resource_exhausted'
          ? 'Too many attempts. Wait a few minutes and try again.'
          : err instanceof ApiError
            ? err.message.charAt(0).toUpperCase() + err.message.slice(1) + '.'
            : 'Sign-in failed.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="signin" id="main">
      <form
        onSubmit={(e) => void submit(e)}
        noValidate
        aria-describedby={error === undefined ? undefined : 'signin-error'}
      >
        <div className="brand">
          <span className="brand-mark">
            <Icon name="flag" size={18} />
          </span>
          flagship
        </div>
        <div>
          <h1>Sign in</h1>
          <p className="muted small">Manage feature flags and rollouts.</p>
        </div>
        {error !== undefined && (
          <div className="banner" role="alert" id="signin-error">
            <Icon name="alert" />
            <p>{error}</p>
          </div>
        )}
        <Field label="Email">
          {(p) => (
            <input
              {...p}
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
              }}
              data-autofocus
            />
          )}
        </Field>
        <Field label="Password">
          {(p) => (
            <input
              {...p}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
              }}
            />
          )}
        </Field>
        <Button type="submit" variant="primary" busy={busy}>
          Sign in
        </Button>
        {sso !== null && (
          <>
            <p className="signin-or muted small" aria-hidden="true">
              or
            </p>
            {/* A full page load: the server answers with a redirect to the provider. */}
            <a className="btn" href={`${sso.loginPath}?next=${encodeURIComponent(next)}`}>
              Sign in with {sso.name}
            </a>
          </>
        )}
      </form>
    </main>
  );
}
