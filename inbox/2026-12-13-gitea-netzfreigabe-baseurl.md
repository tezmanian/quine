# Netzfreigabe für `baseUrl` im Plugin-Host (Entscheidung 0041, Baustein A)

`permissions.network` im Manifest ist statisch (nur Hostnamen), die Gitea-Adresse steht aber in der Konfiguration (`baseUrl`). Die beiden Gitea-Plugins tragen deshalb `network: []` ein. Der Plugin-Host erzwingt die Netzliste für Server-Plugins heute nicht; die Plugins schützen sich selbst: Alle Anfragen gehen nur an den Host aus `baseUrl` (die URL wird nur daraus gebaut), Weiterleitungen werden nie verfolgt, `repoUrl` muss zu `baseUrl` passen, `http` ist nur für `localhost` erlaubt, TLS-Prüfung bleibt immer an.

**Vorschlag (nicht umgesetzt, außerhalb des Scopes):** Der Plugin-Host könnte `isHostAllowed` um den Host aus einem dafür markierten Konfigurationsfeld ergänzen, etwa `"x-quine-network-from": ["baseUrl"]` im `configSchema` des Manifests; dann stünde die Freigabe auch in der Plugin-Ansicht (#386) und ein späterer Erzwinger (Entscheidung 0011) würde sie kennen. Bitte entscheiden, ob gewünscht.
