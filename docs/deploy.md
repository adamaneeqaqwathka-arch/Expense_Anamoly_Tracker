# Deploying the Expense Anomaly Auditor

## The ideas in one minute

- **Docker image**: a sealed package holding Python, the libraries and our code. It runs the same on your laptop,
  on GitHub and on a hosting service, which removes "it works on my machine".
- **Dockerfile**: the recipe for one image. `Dockerfile` makes the API + website; `Dockerfile.streamlit` makes the
  Streamlit prototype.
- **docker-compose.yml**: starts both containers together on your own computer and connects them.
- **CI (GitHub Actions)**: a robot that, on every push, installs the project fresh, runs lint and the tests, and
  builds the Docker image. If something only worked because of a file on your laptop, CI catches it.
- **Hosting (Render)**: runs the image on the internet and gives it a public address.

## 1. Run it locally with Docker

Install Docker Desktop, then from the project folder:

```bash
docker compose up --build
```

- Website and API: http://localhost:8000/ (API docs at `/docs`)
- Streamlit: http://localhost:8501/

Stop with `Ctrl+C`, then `docker compose down`.

To run only the website and API: `docker build -t anomaly-auditor . && docker run --rm -p 8000:8000 anomaly-auditor`

## 2. Put the project on GitHub (CI starts by itself)

```bash
git remote add origin https://github.com/<your-username>/<repo-name>.git
git push -u origin main
```

Open the **Actions** tab on GitHub. The `test` job runs lint and the tests on Python 3.12 and 3.13; the `docker`
job builds both images, starts the API container and checks that `/health` and the website answer. A green tick
means the image works. Data files and `.venv` are not pushed (see `.gitignore`), which is intended.

## 3. Deploy on Render

1. Create an account at render.com and connect your GitHub account.
2. **New > Blueprint**, pick your repository. Render reads `render.yaml` and proposes two services.
3. Apply. The first build takes several minutes.
4. When `anomaly-auditor` is live, copy its address (for example `https://anomaly-auditor.onrender.com`).
   - If the address differs from the one in `render.yaml`, set the `ANOMALY_CORS_ORIGINS` environment variable
     on that service to your real address.
   - Open the `anomaly-auditor-streamlit` service, set `ANOMALY_API_URL` to the same address, and redeploy it.
5. Open the address. The website is the main demo; Streamlit is the second one.

Any other host that runs a Docker image works the same way (the image reads the `PORT` variable).

## Things to know before you demo

- **Free plans sleep and are small.** A sleeping service takes about a minute to wake on the first visit, and small
  plans have limited memory. That is why `render.yaml` limits uploads to 10 MB and 100,000 rows. Open the site a few
  minutes before you present, and use a sample of the Kaggle file (for example 20,000 rows) for the live demo. Check
  Render's current free-plan limits, as they change.
- **One worker, on purpose.** Scored files live in the memory of the running process. A restart, a redeploy or a
  sleep clears them, and the site then says "This result has expired. Upload the file again." That is normal.
- **No login.** Anyone with the address can upload a file. The file is analysed in memory and is not saved, but do
  not put real customer or sensitive data on a public demo. Use the Kaggle data, which is simulated.
- **Settings** are environment variables: `ANOMALY_MAX_UPLOAD_MB`, `ANOMALY_MAX_ROWS`, `ANOMALY_MAX_RUNS`,
  `ANOMALY_RUN_TTL_SECONDS`, `ANOMALY_MAX_TABLE_ROWS`, `ANOMALY_CORS_ORIGINS`, `ANOMALY_WEB_DIR`.
- **If the build fails**, read the log on Render (or the Actions tab) from the bottom up. The first red line is
  usually the cause, and the fix is almost always a missing file or a package version.
