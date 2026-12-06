#!/usr/bin/env bash
# Read-only AWS account preflight for DeployGuard migration. Makes no changes.
# Usage: AWS_PROFILE=<profile> backend/scripts/aws-account-preflight.sh [expected-account-suffix]
# Reads names from backend/.env (state bucket, role ARN, VPC); never prints secrets.
set -uo pipefail
cd "$(dirname "$0")/../.."
want="${1:-9298}"
env_get() { grep -E "^$1=" backend/.env | head -1 | cut -d= -f2-; }
mask() { sed -E 's/[0-9]{8}([0-9]{4})/****\1/g'; }
pass=0; fail=0
chk() { # name, command...
  local n="$1"; shift
  if out=$("$@" 2>&1); then echo "PASS  $n"; pass=$((pass+1)); else echo "FAIL  $n: $(echo "$out" | mask | grep -v "^$" | head -1 | cut -c1-160)"; fail=$((fail+1)); return 1; fi
}

region="$(env_get AWS_REGION)"; region="${region:-us-east-1}"; export AWS_DEFAULT_REGION="$region"
if ! id=$(aws sts get-caller-identity --output json 2>&1); then
  echo "FAIL  sts:GetCallerIdentity: $(echo "$id" | mask | grep -v '^$' | head -1)"
  echo "STOP: no valid AWS identity; nothing else can be checked."; exit 2
fi
acct=$(echo "$id" | python3 -I -c "import sys,json;print(json.load(sys.stdin)['Account'])")
echo "PASS  identity: account ****${acct: -4}, $(echo "$id" | python3 -I -c "import sys,json,re;print(re.sub(r'\d{12}','<acct>',json.load(sys.stdin)['Arn']))")"
[[ "$acct" == *"$want" ]] || { echo "FAIL  account does not end in $want"; exit 3; }

bucket="$(env_get TERRAFORM_STATE_BUCKET)"; role="$(env_get DEPLOYGUARD_GITHUB_ACTIONS_ROLE_ARN)"; vpc="$(env_get DEPLOYGUARD_VPC_ID)"
chk "S3 state bucket exists"            aws s3api head-bucket --bucket "$bucket"
chk "S3 state bucket versioning on"     bash -c "aws s3api get-bucket-versioning --bucket '$bucket' --query Status --output text | grep -q Enabled"
chk "GitHub OIDC provider exists"       bash -c "aws iam list-open-id-connect-providers --query 'OpenIDConnectProviderList[].Arn' --output text | grep -q token.actions.githubusercontent.com"
chk "GitHub Actions role exists"        aws iam get-role --role-name "${role##*/}"
chk "VPC exists"                        aws ec2 describe-vpcs --vpc-ids "$vpc"
chk "ECR reachable"                     aws ecr describe-repositories --max-results 1
chk "ECS reachable"                     aws ecs list-clusters
chk "ELBv2 reachable"                   aws elbv2 describe-load-balancers --page-size 1
chk "EFS reachable"                     aws efs describe-file-systems --max-items 1
chk "Secrets Manager reachable"         aws secretsmanager list-secrets --max-results 1
chk "Cloud Map reachable"               aws servicediscovery list-namespaces --max-results 1
chk "CloudWatch Logs reachable"         aws logs describe-log-groups --limit 1
# Fargate vCPU quota (L-3032A538) is often very low on new accounts.
q=$(aws service-quotas get-service-quota --service-code fargate --quota-code L-3032A538 --query Quota.Value --output text 2>/dev/null) \
  && echo "INFO  Fargate On-Demand vCPU quota: $q" || echo "INFO  Fargate quota not readable"
echo "== $pass passed, $fail failed =="; [ "$fail" -eq 0 ]
