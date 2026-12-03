// Publish-<Name>.ps1: creates the Intune Win32 app through Microsoft Graph and uploads the
// .intunewin (DECISIONS D8). Template in publish.ps1, values from the config. Name, vendor and
// version are validated to a safe charset, so they can sit inside single quoted strings.
import tpl from './publish.ps1?raw';
import type { ScreensaverConfig } from './config';
import { INSTALL_CMD, uninstallCommand } from './scripts';

export function publishFileName(c: ScreensaverConfig) {
  return `Publish-${c.name.replace(/\s+/g, '-')}.ps1`;
}

export function publishPs1(c: ScreensaverConfig): string {
  const sq = (s: string) => s.replace(/'/g, "''");
  return tpl
    .replaceAll('__INSTALL__', sq(INSTALL_CMD))
    .replaceAll('__UNINSTALL__', sq(uninstallCommand(c)))
    .replaceAll('__NAME__', sq(c.name))
    .replaceAll('__VERSION__', sq(c.version))
    .replaceAll('__VENDOR__', sq(c.vendor))
    .replace(/\r?\n/g, '\r\n');
}
