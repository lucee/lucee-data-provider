# Lucee Data provider

This repo contains the application code for the following services used by Lucee

* https://download.lucee.org — already on Google Cloud Run (`apps/download8`, service `lucee-data-provider`)
* https://update.lucee.org and https://extension.lucee.org — the REST app in [`apps/updateserver`](apps/updateserver); live traffic is still on Pixl8, Cloud Run setup is in that README

https://luceeserver.atlassian.net/issues/?jql=labels%20%3D%20%22updates%22

* [`apps/updateserver-maven`](apps/updateserver-maven) — Maven-only Cloud Run image for the same REST endpoints, no S3. Pixl8 keeps using `apps/updateserver`.
* https://artifacts.lucee.org — public R2/Cloudflare host for extension logos (and later other small artifacts). See [`docs/artifacts-lucee-org.md`](docs/artifacts-lucee-org.md).

Cloud Build included-files filters for the Cloud Run deploy triggers are in [`devops/cloudbuild-triggers.md`](devops/cloudbuild-triggers.md).
