# codexa
This is a final capstone for my study about handwritten text recognition

## Manuscript image storage

The API stores uploaded manuscript images in `server/storage/uploads` by default. Set `UPLOAD_FOLDER` to a persistent directory on the API host when deploying; the directory must be shared by all API workers and kept across application restarts and deployments. The database stores paths relative to that storage directory, so changing the configured directory requires moving the existing files or keeping the old directory available during migration.
