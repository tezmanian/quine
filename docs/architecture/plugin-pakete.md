# Plugin-Pakete

Jedes Plugin hat:

```
plugins/<name>/
  quine-plugin.json   Manifest (Typ PluginManifest)
  src/index.ts          export default PluginFactory<…>
  test/
```

Beispiel `quine-plugin.json`:

```json
{
  "name": "@quine/plugin-scm-github",
  "version": "0.1.0",
  "extensionPoint": "scm",
  "displayName": "GitHub",
  "permissions": { "network": ["api.github.com", "github.com"], "secrets": ["GITHUB_TOKEN"] },
  "configSchema": { "type": "object", "properties": { "defaultBase": { "type": "string", "default": "main" } } }
}
```
