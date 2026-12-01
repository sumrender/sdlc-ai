# Deploying sdlc-ai to AWS ECS Fargate

This runbook deploys the same control plane you run locally with Docker, but with
`EXECUTION_PLANE=ecs`: every agent run becomes an ephemeral Fargate task that
injects the shared `sdlc-ai-runtime` image, mounts the EFS project cache, and
talks to the API over private Cloud Map DNS (`http://api.sdlc.internal:3998`).

Terraform state is **local only** (`infra/terraform/terraform.tfstate`, gitignored).
Back that file up; losing it means losing Terraform's view of the stack.

## Prerequisites

- AWS CLI profile `experiment` (or set `AWS_PROFILE`) with permissions for ECS,
  ECR, RDS, S3, EFS, IAM, ALB, ACM, SSM and CloudWatch.
- `terraform >= 1.9`, `docker` with `buildx`, `pnpm`, `curl`.
- A Cloudflare-managed domain only if you want HTTPS.

## 1. Configure variables

```bash
cp infra/terraform/terraform.tfvars.example infra/terraform/terraform.tfvars
# edit region/profile/models as needed; leave domain_name = "" for the first deploy
```

LLM fallback keys are optional. Any non-empty value is stored as an SSM
`SecureString` parameter and injected into the API task at boot.

## 2. First deploy (HTTP)

```bash
./scripts/aws-deploy.sh
```

The script performs `terraform init`, creates the ECR repositories, builds and
pushes the `api`, `web` and `runtime` images with an immutable tag
(`<sha>-<timestamp>`), applies the full stack, waits for ECS services to become
stable, and checks:

- `GET $APP_URL/api/health` → `200`
- `GET $APP_URL/healthz` → `200`
- `GET $APP_URL/internal/runs/probe/spec` → `403`

## 3. Custom domain and HTTPS

1. Add a Cloudflare **CNAME** for your domain pointing at the `alb_dns_name`
   output. Start with the proxy **disabled** (grey cloud).
2. Set `domain_name = "sdlc.example.com"` and re-apply (still `enable_https = false`)
   so the ACM certificate is requested.
3. Read the validation records:

   ```bash
   terraform -chdir=infra/terraform output -json acm_validation_records
   ```

   Create each record in Cloudflare with the proxy **disabled** (DNS only).
4. Once the certificate shows `ISSUED`, set `enable_https = true` and re-apply.
   Port 80 now redirects to 443; the app CNAME can be proxied (Full / strict).

## 4. Operating the stack

Tail logs:

```bash
aws logs tail /ecs/sdlc-ai-exp/api --follow
aws logs tail /ecs/sdlc-ai-exp/workers --follow   # init / worker / sc-* streams
```

Rolling update: run `./scripts/aws-deploy.sh` again. The API service is a
single replica with `deployment_minimum_healthy_percent = 0`, so it is replaced
briefly; workers survive the restart and are re-adopted on boot
(`survivesApiRestart`).

Artifacts live in the private S3 bucket (`S3_ARTIFACTS_BUCKET`) and expire after
30 days. The EFS project cache is mounted at `/mnt/sdlc-cache/<project-slug>` in
every worker and exposed as `/cache`.

## 5. Teardown

```bash
./scripts/aws-destroy.sh
```

This stops running workers, waits for the cluster to drain, deregisters all
`sdlc-worker-*` task definitions, then runs `terraform destroy`. RDS is deleted
without a final snapshot (`db_skip_final_snapshot = true` by default).
