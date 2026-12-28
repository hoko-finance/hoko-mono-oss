import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'react-toastify/ReactToastify.css';
import { App } from './App';
import { AppLockGate } from './components/app-lock';
import { NativeOfflineBanner } from './components/native-offline-banner';
import { HOST } from './host-edition';
// toastify's --toastify-* variables are overridden with design tokens in
// index.css (winning by specificity, not by order)
import './index.css';
import { installPreloadErrorReload } from './lib/preload-error-reload';
import { resumeLastPage } from './lib/resume-page';
import { initTelemetry } from './lib/telemetry';
import { hideLaunchScreen, initNativeShell } from './platform';
import { Providers } from './providers';

// Error reporting (PostHog) is installed before rendering: it takes over
// window.onerror and unhandledrejection, and installed late, errors thrown
// during first-screen rendering would go uncaught. A no-op when
// POSTHOG_PROJECT_TOKEN isn't configured
initTelemetry();

// An installed app opens on the page it was quit on (#2560). Before the boot
// hook below, which may take parameters off the address: one that came with
// any isn't a plain launch
resumeLastPage(HOST.editionDesktopNav.map((item) => item.to));

// The edition seam's boot hook: things like reading URL params that must
// happen before routing (and the OAuth full-page redirect); a no-op in the
// open-source edition and on the paper host (host-edition.tsx)
HOST.bootEdition();

// After a release, an old page requesting chunks with old hashes fails:
// reload once automatically to pick up the new entry (#1116). Installed
// before rendering so the first screen's lazy routes are already covered
installPreloadErrorReload();

// The iOS / Android shell's native side (app version, in-app browser for
// external links) is up before the first render; resolves at once in a
// browser and the desktop app (src/platform)
void initNativeShell().then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Providers>
        {/* Above the routes so the login page has it too; nothing outside
            the iOS / Android apps (#2340) */}
        <NativeOfflineBanner />
        {/* The Face ID / Touch ID lock (#2341): in the first frame, so a
            cold start never draws the account first; iOS app only */}
        <AppLockGate>
          <App />
        </AppLockGate>
      </Providers>
    </StrictMode>,
  );
  // The launch image comes down once the first frame is painted (two
  // frames: the first rAF runs before that paint). No-op outside the apps
  requestAnimationFrame(() => requestAnimationFrame(() => hideLaunchScreen()));
});
