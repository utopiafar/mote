/** Build-shipped Mac plugins. The registry is the one startup seam for
 * host-owned registrations; each plugin lives in its own file and receives
 * only the host/window facts it actually needs. */
import type {DesktopPluginHost} from '../plugin-host/desktop-host';
import {nativeHelperPlugin} from './native-helper';

export interface BuiltinPluginContext {
  readonly host: DesktopPluginHost;
  readonly appVersion: string;
  readonly pageUrl: string;
}

export interface BuiltinDesktopPlugin {
  readonly id: string;
  register(context: BuiltinPluginContext): void | Promise<void>;
}

export const builtinDesktopPlugins: readonly BuiltinDesktopPlugin[] = [
  nativeHelperPlugin,
];

export async function registerBuiltinDesktopPlugins(
  context: BuiltinPluginContext,
  additional: readonly BuiltinDesktopPlugin[] = [],
): Promise<void> {
  for (const plugin of [...builtinDesktopPlugins, ...additional]) await plugin.register(context);
}
