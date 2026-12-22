# pull_classify.sh — sourced by the four pull-backoff loops (ci.yml's
# mysql step, tauri-ci.yml's resolve step, mirror-mysql.yml's copy loop,
# the buildx-mirror builder action). ONE permanent/transient classification
# of docker pull failures: permanent (the image can never come from this
# source) → move to the next source at once; anything else (429/401 token
# blips, TLS, timeouts) → retry with backoff. The list was four-way
# duplicated and had already drifted once — keep it here.
#
# Usage:  . "$GITHUB_WORKSPACE/.github/scripts/pull_classify.sh"
#         pull_is_permanent "$pull_output" && …next source…
pull_is_permanent() {
  case "$1" in
    *"manifest unknown"*|*"repository does not exist"*|*"pull access denied"*|*"access to the resource is denied"*|*"authentication required"*|*"not found"*|*"not_found"*)
      return 0 ;;
    *)
      return 1 ;;
  esac
}