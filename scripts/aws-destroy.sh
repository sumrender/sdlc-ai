#!/usr/bin/env bash
# Stop live workers, deregister worker task definitions, then destroy the stack.
set -euo pipefail

AWS_PROFILE="${AWS_PROFILE:-experiment}"
AWS_REGION="${AWS_REGION:-ap-south-1}"
TF_DIR="infra/terraform"

command -v aws >/dev/null 2>&1 || { echo "ERROR: aws CLI is not installed" >&2; exit 1; }
command -v terraform >/dev/null 2>&1 || { echo "ERROR: terraform is not installed" >&2; exit 1; }

CLUSTER="$(terraform -chdir="$TF_DIR" output -raw ecs_cluster_name)"

echo "==> scaling ECS services to 0 in cluster $CLUSTER"
for svc in api web; do
  aws --profile "$AWS_PROFILE" --region "$AWS_REGION" ecs update-service \
    --cluster "$CLUSTER" --service "$svc" --desired-count 0 >/dev/null 2>&1 || true
done

echo "==> stopping all running tasks in cluster $CLUSTER"
TASKS="$(aws --profile "$AWS_PROFILE" --region "$AWS_REGION" ecs list-tasks \
  --cluster "$CLUSTER" --desired-status RUNNING --query 'taskArns[]' --output text)"

if [ -n "$TASKS" ] && [ "$TASKS" != "None" ]; then
  for task in $TASKS; do
    aws --profile "$AWS_PROFILE" --region "$AWS_REGION" ecs stop-task \
      --cluster "$CLUSTER" --task "$task" --reason "sdlc-ai teardown" >/dev/null
  done
fi

echo "==> waiting for the cluster to drain"
for _ in $(seq 1 60); do
  REMAINING="$(aws --profile "$AWS_PROFILE" --region "$AWS_REGION" ecs list-tasks \
    --cluster "$CLUSTER" --desired-status RUNNING --query 'length(taskArns)' --output text)"
  [ "$REMAINING" = "0" ] && break
  sleep 5
done

echo "==> deregistering sdlc-worker-* task definitions"
TASK_DEFS="$(aws --profile "$AWS_PROFILE" --region "$AWS_REGION" ecs list-task-definitions \
  --family-prefix sdlc-worker --status ACTIVE --query 'taskDefinitionArns[]' --output text)"

if [ -n "$TASK_DEFS" ] && [ "$TASK_DEFS" != "None" ]; then
  for td in $TASK_DEFS; do
    aws --profile "$AWS_PROFILE" --region "$AWS_REGION" ecs deregister-task-definition \
      --task-definition "$td" >/dev/null
  done
fi

echo "==> terraform destroy"
terraform -chdir="$TF_DIR" destroy -auto-approve

echo "Teardown complete."
