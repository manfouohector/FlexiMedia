# Backend — DevMind Media Converter

Backend Node.js / Express / TypeScript dédié à la réception de vidéos via Multer, leur analyse avec FFprobe, l'extraction audio avec FFmpeg via `child_process.spawn()`, le suivi temps réel par Server-Sent Events (SSE), le téléchargement en streaming et le nettoyage automatique des fichiers temporaires.

---

## 1. Architecture du backend

```text
backend/
├── package.json
├── tsconfig.json
├── README.md
├── upload/                         # Dossier temporaire des vidéos reçues par Multer
├── tmp_outputs/                    # Dossier temporaire des fichiers audio générés (créé au démarrage)
├── src/
│   ├── server.ts                   # Point d'entrée HTTP, nettoyage orphelin au démarrage, arrêt propre
│   ├── app.ts                      # Fabrique Express (middlewares, routes, gestion d'erreurs)
│   ├── shared/
│   │   └── middleware/
│   │       ├── errMiddleware.ts    # Gestion centralisée des erreurs Express
│   │       └── sendMessage.ts      # Middleware utilitaire historique
│   └── modules/
│       └── media/
│           ├── config/
│           │   └── mediaConfig.ts          # Configuration média et whitelist formats
│           ├── types/
│           │   └── media.ts                # Types tâches, événements SSE, métadonnées et config
│           ├── uploads/
│           │   └── multerUploads.ts        # Configuration Multer (limite 200 Mo, fileFilter)
│           ├── routes/
│           │   └── conversionRoutes.ts     # Routes /api/conversions
│           ├── controllers/
│           │   └── conversionController.ts # Validation HTTP, SSE, téléchargement, annulation
│           ├── services/
│           │   ├── ffprobeService.ts       # Analyse média avec FFprobe via spawn()
│           │   ├── ffmpegService.ts        # Conversion audio avec FFmpeg via spawn() + -progress pipe:1
│           │   ├── jobManager.ts           # Orchestration, file bornée, SSE et TTL
│           │   └── cleanupService.ts       # Suppression centralisée et nettoyage des orphelins
│           └── utils/
│               ├── pathSecurity.ts         # Validation UUID, confinement chemins et Content-Disposition
│               └── spawnHelper.ts          # Arrêt propre des processus enfants (SIGTERM -> SIGKILL)
└── tests/
    ├── helpers/mockBinaries.ts     # Exécutables simulés Node.js lancés via spawn() pour les tests
    ├── unit.test.ts                # Tests unitaires (sécurité, FFprobe, FFmpeg, CleanupService)
    └── integration.test.ts         # Tests d'intégration HTTP, SSE, streaming, TTL et concurrence
```

---

## 2. Fonctionnement de FFprobe, FFmpeg et `spawn()`

### Exécution sécurisée avec `node:child_process` (`spawn`)

FFprobe et FFmpeg sont lancés avec `spawn(executable, args, { shell: false, windowsHide: true })` :
- Les arguments sont passés sous forme de **tableau** strictement contrôlé par le serveur.
- Aucune commande shell n'est construite à partir de données utilisateur (`shell: false`).
- Les événements `error` (ex. `ENOENT` si l'exécutable est absent), `close`, `stdout` et `stderr` sont gérés explicitement.
- Les messages `stderr` ne sont **pas** interprétés automatiquement comme un échec (FFmpeg y écrit des informations et avertissements non bloquants) ; seul le code de sortie (`code !== 0` ou arrêt par signal) détermine l'échec.
- Des timeouts (`FFPROBE_TIMEOUT_MS`, `FFMPEG_TIMEOUT_MS`) et un `AbortController` permettent d'interrompre les processus (`SIGTERM` puis `SIGKILL` après 2 secondes via `terminateChildProcess`) afin d'éviter les processus orphelins.

### Analyse avec FFprobe (`src/modules/media/services/ffprobeService.ts`)

Arguments exécutés :
```text
ffprobe -v error -print_format json -show_format -show_streams <inputPath>
```
Contrôles appliqués :
1. Vérification que le fichier temporaire existe et n'est pas vide (`size > 0`).
2. Vérification du conteneur réel (`mp4`, `mov`, `avi`, `matroska`, `webm`).
3. Vérification de la présence d'un vrai flux vidéo (hors pochette `attached_pic`).
4. Vérification de la présence d'au moins un flux audio exploitable.
5. Extraction d'une durée positive et inférieure à `MAX_DURATION_SECONDS`.

### Extraction audio avec FFmpeg (`src/modules/media/services/ffmpegService.ts`)

Format de sortie actuellement autorisé dans `ALLOWED_AUDIO_FORMATS` (`src/modules/media/config/mediaConfig.ts`) :
- `mp3` : codec `libmp3lame`, bitrate `192k`, type MIME `audio/mpeg`, extension `.mp3`.

Arguments exécutés :
```text
ffmpeg -y -hide_banner -loglevel warning -nostdin -i <inputPath> -vn -map 0:a:0 -c:a libmp3lame -b:a 192k -progress pipe:1 -nostats <outputPath>
```
- `-progress pipe:1` envoie les blocs d'avancement réels sur `stdout` (`out_time_us`, `out_time`, `progress=continue|end`).
- La progression en pourcentage est calculée uniquement à partir de `processedTime / totalDuration` (bornée entre `0` et `99` pendant le traitement, puis `100` après vérification que le fichier de sortie existe et n'est pas vide).

---

## 3. Dépendances et exécutables système

### Dépendances Node.js (`backend/package.json`)
- **Runtime :** Node.js v22.18+ / v24+ / v26+ (exécutant directement TypeScript nativement ; vérifié avec Node.js `v26.13.0`).
- **Paquets npm :** `express` (`^5.3.0`), `multer` (`^2.5.0`).
- **Dépendances de développement :** `typescript`, `@types/express`, `@types/multer`, `@types/node`.

### Installation de FFmpeg et FFprobe sous Windows

1. **Via winget (recommandé) :**
   ```powershell
   winget install Gyan.FFmpeg
   ```
   Puis redémarre ton terminal pour actualiser le `PATH`.
2. **Ou installation manuelle :**
   - Télécharge une build statique Windows (ex. *Gyan.dev* `ffmpeg-release-essentials.zip`).
   - Extrais l'archive, par exemple dans `C:\ffmpeg`.
   - Ajoute `C:\ffmpeg\bin` à la variable d'environnement `PATH` (ou configure `FFMPEG_PATH` et `FFPROBE_PATH`).
3. **Vérification :**
   ```powershell
   ffmpeg -version
   ffprobe -version
   ```

---

## 4. Variables d'environnement

| Variable | Défaut | Description |
| --- | --- | --- |
| `PORT` | `3000` | Port d'écoute du serveur Express |
| `UPLOAD_DIR` | `upload` | Dossier des vidéos temporaires reçues par Multer |
| `OUTPUT_DIR` | `tmp_outputs` | Dossier temporaire des fichiers audio convertis (hors dossier public) |
| `FFMPEG_PATH` | `ffmpeg` | Chemin vers l'exécutable `ffmpeg` |
| `FFPROBE_PATH` | `ffprobe` | Chemin vers l'exécutable `ffprobe` |
| `MAX_DURATION_SECONDS` | `3600` | Durée vidéo maximale autorisée (en secondes) |
| `MAX_CONCURRENT_JOBS` | `2` | Nombre maximal de conversions simultanées |
| `MAX_QUEUED_JOBS` | `10` | Taille maximale de la file d'attente au-delà de `MAX_CONCURRENT_JOBS` |
| `FFPROBE_TIMEOUT_MS` | `30000` | Délai maximal d'exécution de FFprobe (ms) |
| `FFMPEG_TIMEOUT_MS` | `900000` | Délai maximal d'exécution de FFmpeg (ms, 15 min) |
| `OUTPUT_TTL_MS` | `900000` | Durée de conservation du fichier audio avant suppression auto (ms, 15 min) |
| `JOB_STATE_TTL_MS` | `1800000` | Durée de conservation de l'état de la tâche en mémoire (ms, 30 min) |
| `ORPHAN_MAX_AGE_MS` | `3600000` | Âge minimal d'un fichier orphelin dans `upload/` pour nettoyage auto (ms, 1 h) |
| `SSE_HEARTBEAT_MS` | `15000` | Intervalle des commentaires heartbeat SSE `: heartbeat` (ms) |

---

## 5. Endpoints disponibles

### `GET /api/health`
Vérifie l'état du backend et la charge courante (`activeJobs`, `queuedJobs`, `totalJobs`).

### `POST /api/conversions`
Reçoit une vidéo via `multipart/form-data` (Multer, limite `200 Mo`, champ `video`) et démarre le traitement asynchrone.
- **Champs multipart :**
  - `video` (fichier requis) : types MIME acceptés par Multer (`video/mp4`, `video/avi`, `video/mov`, `video/mkv`).
  - `format` (optionnel, défaut `mp3`) : format audio de sortie autorisé (`mp3`).
- **Réponse `202 Accepted` :**
  ```json
  {
      "success": true,
      "message": "Fichier vidéo reçu, traitement démarré",
      "data": {
          "jobId": "550e8400-e29b-41d4-a716-446655440000",
          "status": "uploaded",
          "stage": "upload",
          "progress": null,
          "format": "mp3",
          "downloadFilename": "ma_video.mp3",
          "downloadReady": false,
          "statusUrl": "/api/conversions/550e8400-e29b-41d4-a716-446655440000",
          "eventsUrl": "/api/conversions/550e8400-e29b-41d4-a716-446655440000/events",
          "downloadUrl": "/api/conversions/550e8400-e29b-41d4-a716-446655440000/download",
          "cancelUrl": "/api/conversions/550e8400-e29b-41d4-a716-446655440000"
      }
  }
  ```

### `GET /api/conversions/:jobId`
Retourne l'état courant de la tâche (`200 OK`, `400` si UUID invalide, `404` si inconnue ou expirée).

### `GET /api/conversions/:jobId/events`
Flux **Server-Sent Events (`text/event-stream`)** :
- Rejoue immédiatement l'historique des événements de la tâche si le client se connecte après le démarrage.
- Diffuse les événements en temps réel tant que la tâche est active.
- Envoie des heartbeats périodiques et libère proprement les clients déconnectés.

### `GET /api/conversions/:jobId/download`
Télécharge le fichier audio converti en streaming (`fs.createReadStream` + `stream.pipeline`) :
- Vérifie que `jobId` est un UUID v4 valide, que la tâche est `completed` (`409` si en cours, `410` si échouée/annulée/expirée/déjà téléchargée).
- Vérifie le confinement du chemin dans `OUTPUT_DIR`.
- Définit `Content-Type: audio/mpeg`, `Content-Length`, `Content-Disposition` sanitisé, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.

### `DELETE /api/conversions/:jobId`
Annule une tâche en file d'attente ou en cours d'analyse/conversion, tue le processus FFprobe/FFmpeg actif, supprime les fichiers temporaires associés et émet l'événement `cancelled`.

*(La route historique `POST /test` de `server.ts` est conservée dans `app.ts` pour compatibilité.)*

---

## 6. Format des événements SSE

Chaque événement est envoyé sous la forme SSE standard (`id`, `event`, `data`) avec un payload JSON :

```json
{
    "jobId": "550e8400-e29b-41d4-a716-446655440000",
    "type": "progress",
    "stage": "conversion",
    "status": "processing",
    "progress": 45,
    "message": "Conversion en cours",
    "details": {
        "processedTime": 18,
        "totalDuration": 40
    },
    "timestamp": "2026-12-11T15:00:00.000Z"
}
```

Types d'événements émis :
1. `received` (`stage: "upload"`, `status: "uploaded"`, `progress: null`)
2. `analysis_started` (`stage: "analysis"`, `status: "probing"`, `progress: null`)
3. `analysis_completed` (`stage: "analysis"`, `status: "probed"`, `progress: null`)
4. `conversion_started` (`stage: "conversion"`, `status: "processing"`, `progress: 0`)
5. `progress` (`stage: "conversion"`, `status: "processing"`, `progress: 0..99`)
6. `completed` (`stage: "completed"`, `status: "completed"`, `progress: 100`)
7. `failed` (`stage: "error"`, `status: "failed"`)
8. `cancelled` (`stage: "cancelled"`, `status: "cancelled"`)

---

## 7. Cycle de vie et nettoyage automatique des fichiers

Le nettoyage est centralisé dans `src/modules/media/services/cleanupService.ts` avec déduplication des suppressions concurrentes et vérification stricte que tout chemin supprimé appartient à `UPLOAD_DIR` ou `OUTPUT_DIR` :

1. **Réception :** Multer enregistre la vidéo dans `upload/`. Si la validation initiale échoue (fichier vide, format de sortie interdit, file saturée), le fichier est supprimé immédiatement.
2. **Conversion réussie :** Dès que le `.mp3` généré est vérifié (présent et non vide), la vidéo d'entrée est supprimée.
3. **Téléchargement réussi :** Une fois `pipeline(readStream, res)` terminé avec succès (`res.writableFinished && !res.errored`), le fichier audio est supprimé immédiatement.
4. **Téléchargement interrompu :** Si le transfert est interrompu avant la fin, le fichier audio est **conservé** jusqu'à une nouvelle tentative réussie ou l'expiration du TTL.
5. **Non-téléchargement (TTL) :** Si aucun téléchargement réussi n'a lieu avant `OUTPUT_TTL_MS`, un timer supprime automatiquement le fichier audio.
6. **Échec ou annulation :** La vidéo source et tout fichier de sortie partiel sont supprimés.
7. **Arrêt inattendu / fichiers orphelins :** Au démarrage du serveur (`server.ts`) et périodiquement, `cleanupOrphanFiles()` nettoie les fichiers résiduels de `tmp_outputs/` et les fichiers anciens de `upload/` qui ne correspondent à aucune tâche active.

---

## 8. Sécurité et limites connues

### Protections en place
- Validation stricte du format de sortie via whitelist serveur (`ALLOWED_AUDIO_FORMATS`).
- Inspection réelle du conteneur, des flux vidéo/audio et de la durée via FFprobe (rejette les fichiers texte/images/exécutables renommés en `.mp4`).
- Aucune concaténation shell (`spawn` avec tableau d'arguments et `shell: false`).
- Noms de fichiers temporaires générés côté serveur (`uuidv4.mp3` en sortie) et sanitisation stricte du nom de téléchargement dans `Content-Disposition`.
- Validation stricte UUID v4 sur `:jobId` et confinement de chemins (`isPathInsideDir` + `isRealPathInsideDir`).
- Limites de ressources : taille upload Multer (`200 Mo`), durée max (`MAX_DURATION_SECONDS`), file bornée (`MAX_CONCURRENT_JOBS`, `MAX_QUEUED_JOBS`), timeouts FFprobe/FFmpeg, buffers `stdout`/`stderr` bornés.
- Messages d'erreur clients expurgés des chemins système et stack traces.

### Limites connues et documentées
- **Absence d'authentification utilisateur :** conformément au périmètre actuel du projet, aucun système de comptes/tokens n'est implémenté ; toute personne disposant d'un `jobId` UUID v4 valide peut consulter son état ou le télécharger avant expiration/suppression.
- **Stockage Multer existant (`src/modules/media/uploads/multerUploads.ts`) :** conservé tel quel selon les consignes ; il nomme les fichiers entrants avec `Date.now() + "mp4"`, ce qui peut provoquer une collision si deux uploads arrivent exactement dans la même milliseconde, et il accepte les MIME `video/mov` / `video/mkv` (certains navigateurs envoient `video/quicktime` ou `video/x-matroska`).
- **État en mémoire :** les tâches en cours sont stockées en mémoire (`Map`), sans persistance Redis/BDD, ce qui correspond à cette première version mono-instance.

---

## 9. Exemples de tests avec Postman

1. **Démarrer la conversion :**
   - Méthode : `POST` — URL : `http://localhost:3000/api/conversions`
   - Body : `form-data`
     - Clé `video` (type `File`) : sélectionner une vidéo `.mp4` valide.
     - Clé `format` (type `Text`, optionnel) : `mp3`.
   - Copier le `data.jobId` retourné (`202 Accepted`).
2. **Suivre l'état :**
   - Méthode : `GET` — URL : `http://localhost:3000/api/conversions/{{jobId}}`
3. **Écouter le flux SSE :**
   - Dans Postman (requête HTTP GET ou SSE) : `GET http://localhost:3000/api/conversions/{{jobId}}/events`
   - Ou via PowerShell : `curl.exe -N http://localhost:3000/api/conversions/<jobId>/events`
4. **Télécharger l'audio :**
   - Méthode : `GET` — URL : `http://localhost:3000/api/conversions/{{jobId}}/download` (utiliser *Send and Download* dans Postman).
5. **Annuler une conversion en cours :**
   - Méthode : `DELETE` — URL : `http://localhost:3000/api/conversions/{{jobId}}`

---

## 10. Procédure de vérification sous Windows

### Exécuter les tests automatisés du backend
Depuis le dossier `backend/` :
```powershell
npm.cmd test
```
*(Utilise `node --test` avec des exécutables simulés Node.js lancés via `spawn()`, ce qui permet de valider toute la chaîne même si `ffmpeg.exe` n'est pas encore installé.)*

### Lancer et vérifier manuellement avec un vrai FFmpeg sous Windows
1. Vérifier que `ffmpeg` et `ffprobe` répondent :
   ```powershell
   ffmpeg -version
   ffprobe -version
   ```
2. Démarrer le serveur depuis `backend/` :
   ```powershell
   npm.cmd start
   ```
3. Vérifier la santé du serveur dans un second terminal PowerShell :
   ```powershell
   curl.exe http://localhost:3000/api/health
   ```
4. Tester une conversion réelle :
   ```powershell
   curl.exe -X POST -F "video=@C:\chemin\vers\video.mp4;type=video/mp4" -F "format=mp3" http://localhost:3000/api/conversions
   ```
5. Télécharger le résultat (remplacer `<jobId>`) :
   ```powershell
   curl.exe -OJ http://localhost:3000/api/conversions/<jobId>/download
   ```
6. Vérifier que `backend/upload/` et `backend/tmp_outputs/` ne conservent plus les fichiers temporaires après conversion et téléchargement.
