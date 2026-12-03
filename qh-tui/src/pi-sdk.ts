import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Pi 1.6.0 ships its SDK in both the module-per-file development build and the
// bundled build used by its native CLI. Loading the latter avoids thousands of
// module resolution and file reads on Windows. Keep the published SDK types.
const entry = import.meta.resolve('@earendil-works/pi-coding-agent');
const bundle = fileURLToPath(new URL('./bundle/index.js', entry));
const sdk: typeof import('@earendil-works/pi-coding-agent') = createRequire(import.meta.url)(
  existsSync(bundle) ? bundle : fileURLToPath(entry)
);
export const {
  AgentSessionRuntime,
  InteractiveMode,
  CustomEditor,
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  loadProjectContextFiles,
  SessionManager,
  SettingsManager,
} = sdk;
