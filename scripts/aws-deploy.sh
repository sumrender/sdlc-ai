#!/usr/bin/env bash
# Build, push and deploy sdlc-ai to AWS ECS Fargate.
set -euo pipefail

AWS_PROFILE="${AWS_PROFILE:-experiment}"
AWS_REGION="${AWS_REGION:-ap-south-1}"
TF_DIR="infra/terraform"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

command -v aws >/dev/null 2>&1 || fail "aws CLI is not installed"
command -v terraform >/dev/null 2>&1 || fail "terraform is not installed"
command -v docker >/dev/null 2>&1 || fail "docker is not installed"
docker buildx version >/dev/null 2>&1 || fail "docker buildx is not available"
command -v pnpm >/dev/null 2>&1 || fail "pnpm is not installed"

echo "==> verifying AWS credentials (profile: $AWS_PROFILE)"
aws --profile "$AWS_PROFILE" --region "$AWS_REGION" sts get-caller-identity >/dev/null

[ -f "$TF_DIR/terraform.tfvars" ] || fail "$TF_DIR/terraform.tfvars is missing. Copy $TF_DIR/terraform.tfvars.example and set your values."

echo "==> terraform init"
terraform -chdir="$TF_DIR" init -input=false

echo "==> bootstrapping ECR repositories"
terraform -chdir="$TF_DIR" apply -auto-approve \
  -target=aws_ecr_repository.api \
  -target=aws_ecr_repository.web \
  -target=aws_ecr_repository.runtime

ECR_API="$(terraform -chdir="$TF_DIR" output -raw ecr_api_url)"
ECR_WEB="$(terraform -chdir="$TF_DIR" output -raw ecr_web_url)"
ECR_RUNTIME="$(terraform -chdir="$TF_DIR" output -raw ecr_runtime_url)"

ARCH="$(grep -E '^[[:space:]]*ecs_cpu_architecture' "$TF_DIR/terraform.tfvars" 2>/dev/null | head -n1 | sed -E 's/.*=[[:space:]]*"?([A-Za-z0-9_]+)"?.*/\1/' || true)"
ARCH="${ARCH:-X86_64}"
if [ "$ARCH" = "ARM64" ]; then
  PLATFORM="linux/arm64"
else
  PLATFORM="linux/amd64"
fi

TAG="$(git rev-parse --short HEAD)-$(date +%Y%m%d%H%M%S)"
REGISTRY="${ECR_API%%/*}"

echo "==> docker login $REGISTRY"
aws --profile "$AWS_PROFILE" --region "$AWS_REGION" ecr get-login-password \
  | docker login --username AWS --password-stdin "$REGISTRY"

echo "==> building and pushing API image ($TAG, $PLATFORM)"
docker buildx build --platform "$PLATFORM" --push \
  -f docker/Dockerfile.api \
  -t "${ECR_API}:${TAG}" .

echo "==> building and pushing web image ($TAG, $PLATFORM)"
docker buildx build --platform "$PLATFORM" --push \
  --build-arg VITE_BE_ORIGIN=/api \
  -f docker/Dockerfile.web \
  -t "${ECR_WEB}:${TAG}" .

echo "==> building and pushing runtime image ($TAG, $PLATFORM)"
RUNTIME_IMAGE="${ECR_RUNTIME}:${TAG}" DOCKER_PLATFORM="$PLATFORM" DOCKER_PUSH=true pnpm sandbox:build

echo "==> terraform apply (image_tag=$TAG)"
terraform -chdir="$TF_DIR" apply -auto-approve -var="image_tag=${TAG}"

CLUSTER="$(terraform -chdir="$TF_DIR" output -raw ecs_cluster_name)"
APP_URL="$(terraform -chdir="$TF_DIR" output -raw app_url)"

echo "==> waiting for ECS services to stabilize"
aws --profile "$AWS_PROFILE" --region "$AWS_REGION" ecs wait services-stable \
  --cluster "$CLUSTER" --services api web

echo "==> smoke checks"
CF_ACCESS_TOKEN_FILE="${CF_ACCESS_TOKEN_FILE:-$HOME/.cloudflared/sdlc-ai-service-token.env}"
if [ -z "${CF_ACCESS_CLIENT_ID:-}" ] || [ -z "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
  if [ -r "$CF_ACCESS_TOKEN_FILE" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$CF_ACCESS_TOKEN_FILE"
    set +a
  fi
fi

CURL_CF_ARGS=()
if [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
  CURL_CF_ARGS=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET")
fi

curl -fsS ${CURL_CF_ARGS[@]+"${CURL_CF_ARGS[@]}"} "$APP_URL/api/health" >/dev/null
curl -fsS ${CURL_CF_ARGS[@]+"${CURL_CF_ARGS[@]}"} "$APP_URL/healthz" >/dev/null
INTERNAL_STATUS="$(curl -s -o /dev/null -w '%{http_code}' ${CURL_CF_ARGS[@]+"${CURL_CF_ARGS[@]}"} "$APP_URL/internal/runs/probe/spec")"
[ "$INTERNAL_STATUS" = "403" ] || fail "/internal/* returned $INTERNAL_STATUS, expected 403"

echo
echo "Deployed: $APP_URL"
echo "ALB DNS:  $(terraform -chdir="$TF_DIR" output -raw alb_dns_name)"
echo
terraform -chdir="$TF_DIR" output -json cloudflare_dns_instructions
echo
