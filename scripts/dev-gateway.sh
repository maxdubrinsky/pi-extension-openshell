#!/usr/bin/env bash
# Throwaway local OpenShell gateway on a kind Kubernetes cluster for developing
# and testing this extension.
#
# Installs the published OpenShell Helm chart with TLS disabled and
# unauthenticated loopback access so the SDK can connect with no certificates.
# Everything lives in the dedicated kind cluster and ${OPENSHELL_DEV_DIR:-~/openshell};
# neither ~/.kube/config nor ~/.config/openshell is modified.
#
#   ./scripts/dev-gateway.sh up      # create or recreate the cluster, then print the URL
#   ./scripts/dev-gateway.sh down    # delete the kind cluster
#   ./scripts/dev-gateway.sh reset   # delete the kind cluster and local state dir
#   ./scripts/dev-gateway.sh logs    # print gateway and controller logs
#
# Needs docker, kind, kubectl, and helm.

set -euo pipefail

CLUSTER=${OPENSHELL_DEV_CLUSTER:-pi-openshell-test}
HOST_PORT=${OPENSHELL_DEV_PORT:-28080}
NODE_PORT=${OPENSHELL_DEV_NODE_PORT:-30080}
DIR=${OPENSHELL_DEV_DIR:-$HOME/openshell}
CHART=oci://quay.io/ai-openshell/charts/openshell
AGENT_SANDBOX_VERSION=${AGENT_SANDBOX_VERSION:-v1.0.3}
KUBECONFIG_FILE=$DIR/kubeconfig

# SDK X.Y.Z is built from core vX.Y.Z, so test against the Helm chart release
# that matches the installed SDK. OPENSHELL_IMAGE_TAG overrides (e.g. "latest").
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SDK_VERSION=$(node -p "require('$ROOT/node_modules/@ai-openshell/sdk/package.json').version" 2>/dev/null || true)
TAG=${OPENSHELL_IMAGE_TAG:-${SDK_VERSION:-latest}}
CHART_VERSION=${TAG#v}

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "missing required tool: $1" >&2
    exit 1
  }
}

dump_logs() {
  export KUBECONFIG=$KUBECONFIG_FILE
  if [ ! -f "$KUBECONFIG" ]; then
    kind get kubeconfig --name "$CLUSTER" >"$KUBECONFIG" 2>/dev/null || return 0
  fi
  echo "=== pods ==="
  kubectl get pods -A -o wide || true
  echo "=== events (openshell) ==="
  kubectl -n openshell get events --sort-by=.lastTimestamp || true
  for ns in openshell agent-sandbox-system; do
    for pod in $(kubectl -n "$ns" get pods -o name 2>/dev/null || true); do
      echo "=== $ns/$pod ==="
      kubectl -n "$ns" logs "$pod" --all-containers --tail=120 || true
    done
  done
}

up() {
  need docker
  need kind
  need kubectl
  need helm

  mkdir -p "$DIR"

  local version_args=()
  if [ -n "$CHART_VERSION" ] && [ "$CHART_VERSION" != "latest" ]; then
    version_args=(--version "$CHART_VERSION")
    # Core publishes the chart shortly after tagging; wait briefly if needed.
    for i in $(seq 1 10); do
      helm show chart "$CHART" "${version_args[@]}" >/dev/null 2>&1 && break
      if [ "$i" -eq 10 ]; then
        echo "chart $CHART:$CHART_VERSION not published yet" >&2
        exit 1
      fi
      echo "waiting for chart $CHART_VERSION ($i/10) ..."
      sleep 30
    done
  fi

  if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
    kind delete cluster --name "$CLUSTER" >/dev/null
  fi

  cat >"$DIR/kind.yaml" <<YAML
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    extraPortMappings:
      - containerPort: $NODE_PORT
        hostPort: $HOST_PORT
        listenAddress: 127.0.0.1
YAML

  echo "creating kind cluster $CLUSTER"
  kind create cluster --name "$CLUSTER" --config "$DIR/kind.yaml" --kubeconfig "$KUBECONFIG_FILE" --wait 120s
  export KUBECONFIG=$KUBECONFIG_FILE

  echo "installing agent-sandbox $AGENT_SANDBOX_VERSION"
  kubectl apply -f "https://github.com/kubernetes-sigs/agent-sandbox/releases/download/$AGENT_SANDBOX_VERSION/sandbox.yaml"
  for i in $(seq 1 60); do
    established=$(kubectl get crd/sandboxes.agents.x-k8s.io \
      -o 'jsonpath={.status.conditions[?(@.type=="Established")].status}' 2>/dev/null || true)
    [ "$established" != "True" ] || break
    if [ "$i" -eq 60 ]; then
      echo "agent-sandbox CRD not established after 120s" >&2
      exit 1
    fi
    sleep 2
  done
  kubectl -n agent-sandbox-system rollout status deployment/agent-sandbox-controller --timeout=300s

  cat >"$DIR/values.yaml" <<YAML
server:
  disableTls: true
  telemetryEnabled: false
  auth:
    allowUnauthenticatedUsers: true
gatewayConfig:
  openshell.gateway.auth:
    allow_unauthenticated_users: true
service:
  type: NodePort
  nodePort: $NODE_PORT
YAML

  echo "installing openshell chart ($TAG)"
  if ! helm install openshell "$CHART" "${version_args[@]}" \
    --namespace openshell --create-namespace \
    --set fullnameOverride=openshell \
    --values "$DIR/values.yaml" \
    --wait --timeout 10m; then
    echo "gateway failed to start:" >&2
    dump_logs >&2
    exit 1
  fi

  for i in $(seq 1 60); do
    if (exec 3<>"/dev/tcp/127.0.0.1/$HOST_PORT") 2>/dev/null; then
      echo "gateway $TAG: http://127.0.0.1:$HOST_PORT"
      echo
      echo "run the live test with:"
      echo "  OPENSHELL_TEST_GATEWAY=http://127.0.0.1:$HOST_PORT node --test test/live.test.ts"
      return 0
    fi
    sleep 2
  done

  echo "gateway never accepted connections on 127.0.0.1:$HOST_PORT" >&2
  dump_logs >&2
  exit 1
}

down() {
  if command -v kind >/dev/null 2>&1 && kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
    kind delete cluster --name "$CLUSTER" >/dev/null
  fi
  echo "removed kind cluster $CLUSTER"
}

reset() {
  down
  rm -rf "$DIR/kubeconfig" "$DIR/kind.yaml" "$DIR/values.yaml"
  echo "state reset"
}

case "${1:-up}" in
  up) up ;;
  down) down ;;
  reset) reset ;;
  logs) dump_logs ;;
  *) echo "usage: $0 [up|down|reset|logs]" >&2; exit 2 ;;
esac
