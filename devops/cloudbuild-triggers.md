# Cloud Build trigger included-files filters

The three Cloud Run services in project `fine-way-396107` (region `europe-west1`) each have a Cloud Build GitHub trigger on `^main$` in this repository. Included-files filters are trigger settings in GCP. Git cannot apply them. After changing this file, run `devops/cloudbuild-trigger-filters.sh --apply` (or follow the console steps below) so the filters in GCP match the lists here.

A push to `main` starts a build only when at least one changed path matches that trigger's globs. Without a filter, every push rebuilds and deploys the service.

The `apps/skill` README says that Cloud Run service should no longer be deployed (live traffic is on Cloudflare Workers). The trigger still exists and still deploys. This file only documents the filters; it does not disable the triggers.

The former Cloud Run service `forgebox` (`apps/maven-bridge`) has been removed. `maven.lucee-services.com` is served by the Cloudflare Worker in `apps/maven-bridge-worker`. The Cloud Build trigger `rmgpgab-forgebox-europe-west1-lucee-lucee-data-provider--malxe` must stay disabled (or be deleted) in GCP.

## Filters

Globs are relative to the repository root. Use one pattern per line in the console, or a comma-separated list with `gcloud` (not semicolons).

### lucee-update

- Trigger id: `b40e43f4-fd52-45bf-800e-31657819f623`
- Trigger name: `rmgpgab-lucee-update-europe-west1-lucee-lucee-data-provider-mgk`
- Cloud Run service: `lucee-update`
- Build inputs: `apps/updateserver-maven/Dockerfile` (context is the repo root), which copies `apps/updateserver-maven/` and `devops/.CFconfig-update.json5`. Config file: `apps/updateserver-maven/cloudbuild.yaml`.
- Included files (already set in the console; leave as they are):

```
apps/updateserver-maven/**
apps/updateserver/Dockerfile
devops/.CFconfig-update.json5
```

- Console: [edit trigger b40e43f4](https://console.cloud.google.com/cloud-build/triggers;region=global/edit/b40e43f4-fd52-45bf-800e-31657819f623?project=fine-way-396107)

### skill

- Trigger id: `8ca7872c-c0b7-4d26-b726-58faf73a42b8`
- Trigger name: `rmgpgab-skill-europe-west1-lucee-lucee-data-provider--maynn`
- Cloud Run service: `skill`
- Build inputs: `apps/skill/Dockerfile` (context is `apps/skill/`). No shared `devops/` files. The Cloudflare Worker in `apps/skill-worker` is deployed separately and is not part of this trigger.
- Included files:

```
apps/skill/**
```

- Console: [edit trigger 8ca7872c](https://console.cloud.google.com/cloud-build/triggers;region=global/edit/8ca7872c-c0b7-4d26-b726-58faf73a42b8?project=fine-way-396107)

### lucee-data-provider

- Trigger id: `f1427889-2f3b-4bf4-a448-7b3f02a41fbd`
- Trigger name: `rmgpgab-lucee-data-provider-europe-west1-lucee-lucee-data-prrem`
- Cloud Run service: `lucee-data-provider` (`download.lucee.org`)
- Build inputs: `apps/download8/Dockerfile` (context is `apps/download8/`). No shared `devops/` files. The older `apps/download` tree and `devops/Dockerfile.download` are not used by this trigger.
- Included files:

```
apps/download8/**
```

- Console: [edit trigger f1427889](https://console.cloud.google.com/cloud-build/triggers;region=global/edit/f1427889-2f3b-4bf4-a448-7b3f02a41fbd?project=fine-way-396107)

## Apply with gcloud

Authenticated to project `fine-way-396107`, from any directory:

```
./devops/cloudbuild-trigger-filters.sh
```

prints the commands. To apply them:

```
./devops/cloudbuild-trigger-filters.sh --apply
```

Or run the updates yourself (region `global`; the first trigger already has these globs and is included so the script is idempotent):

```
gcloud builds triggers update github b40e43f4-fd52-45bf-800e-31657819f623 \
  --project=fine-way-396107 --region=global \
  --included-files='apps/updateserver-maven/**,apps/updateserver/Dockerfile,devops/.CFconfig-update.json5'

gcloud builds triggers update github 8ca7872c-c0b7-4d26-b726-58faf73a42b8 \
  --project=fine-way-396107 --region=global \
  --included-files='apps/skill/**'

gcloud builds triggers update github f1427889-2f3b-4bf4-a448-7b3f02a41fbd \
  --project=fine-way-396107 --region=global \
  --included-files='apps/download8/**'
```

Confirm with:

```
for id in \
  b40e43f4-fd52-45bf-800e-31657819f623 \
  8ca7872c-c0b7-4d26-b726-58faf73a42b8 \
  f1427889-2f3b-4bf4-a448-7b3f02a41fbd
do
  echo "=== $id ==="
  gcloud builds triggers describe "$id" \
    --project=fine-way-396107 --region=global \
    --format='value(name,includedFiles)'
done
```

If `--region=global` is rejected, open the trigger in the console (links above) and read the region from the page URL, then rerun with that region.

## Apply in the console

For each of the three triggers (`lucee-update`, `skill`, `lucee-data-provider`):

1. Open the "edit trigger" link in the section above.
2. Under **Included files filter (glob)**, confirm the glob (or globs) listed for that trigger, one per line.
3. Do not change the branch pattern, configuration type, or substitution variables.
4. Save.

Leave the `lucee-update` filter as it is.
