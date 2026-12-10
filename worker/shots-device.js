'use strict';

// The device a shots browser presents as, and the density its stills are
// saved at: one place for the shots agent's browsers
// (write-shots-mcp-config.js), the shots bridge that says each still's
// density as it saves it (shots-mcp.js), and the deterministic first pass
// (shots-replay.js), so a still the pass takes is the one the agent's
// browser would have taken.
//
// A phone screen (narrower than a tablet) is shot in a browser presenting as
// an iPhone running Safari through Playwright's device descriptor: its user
// agent, touch, isMobile and density. A desktop screen is shot in a plain
// browser.
//
// In a run taken at the screen's own density (SHOTS_DEVICE_DENSITY=1, which
// the platform sets from services/shots-density.js) the stills are saved at
// device scale: the phone's density is its device's (3), and a desktop
// browser draws at 3 too, so a card can zoom into a change without drawing
// it soft. Playwright takes a density only with a fixed viewport, so the
// agent's desktop browser opens at 1280x720 and is resized to each declared
// screen before it shoots. Off, every still is saved at 1x (CSS scale).

const PHONE_DEVICE = 'iPhone 15';
const PHONE_DENSITY = 3;
const DESKTOP_DENSITY = 3;
const DESKTOP_DENSITY_VIEWPORT = Object.freeze({ width: 1280, height: 720 });

const deviceDensityOn = (env = process.env) => env.SHOTS_DEVICE_DENSITY === '1';

// The device pixels per CSS pixel a still from this browser is saved at.
const stillDensity = ({ phone, deviceDensity }) => (deviceDensity ? (phone ? PHONE_DENSITY : DESKTOP_DENSITY) : 1);

// A desktop browser's own context options at device density (a phone's come
// from its device descriptor); `viewport` is the screen it opens at.
const desktopDensityOptions = (deviceDensity, viewport = DESKTOP_DENSITY_VIEWPORT) => (deviceDensity
  ? { viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: DESKTOP_DENSITY } : {});

// A browser context's options for one screen, as the agent's browser has
// them once resized to it: the phone's device descriptor (`devices`, from
// Playwright) or the desktop's density, at the screen's own size.
function screenContextOptions({ devices, phone, deviceDensity, viewport }) {
  return {
    ...(phone ? devices[PHONE_DEVICE] : desktopDensityOptions(deviceDensity, viewport)),
    viewport: { width: viewport.width, height: viewport.height },
  };
}

module.exports = {
  PHONE_DEVICE, PHONE_DENSITY, DESKTOP_DENSITY, DESKTOP_DENSITY_VIEWPORT,
  deviceDensityOn, stillDensity, desktopDensityOptions, screenContextOptions,
};
