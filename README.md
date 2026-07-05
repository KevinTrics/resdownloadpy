# resdownloadpy

res-downloader Python Web UI - REST API frontend for [res-downloader](https://github.com/putyy/res-downloader) Go+Wails backend.

## Features

- Real-time resource monitoring via WebSocket
- Proxy toggle control
- Resource filtering and deduplication
- Video title parsing
- Download management
- Cache cleanup

## Prerequisites

- [res-downloader v3.1.3+](https://github.com/putyy/res-downloader/releases) (Go+Wails version with REST API)
- Node.js v18+

## Quick Start

```bash
npm install express ws
node server.js
```

Open http://localhost:3456 in your browser.

## Architecture

``
res-downloader.exe (Go+Wails, port 8899)
    ├── MITM Proxy (intercepts media traffic)
    └── REST API (/api/resources, /api/download, etc.)
            ↑
    server.js (Express + WebSocket, port 3456)
            ↑
    Browser (index.html)
`

## License

MIT
