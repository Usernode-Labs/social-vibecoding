-- No votes can end a vote to close a request, as they set a change aside
-- (src/workflow/governance-proposal/machine.ts, state 'rejected'). When it
-- ended and why are the machine's to say, as its other endings are.
DROP TRIGGER IF EXISTS issues_wf_governance_owned ON issues;
CREATE TRIGGER issues_wf_governance_owned
  BEFORE UPDATE ON issues
  FOR EACH ROW
  WHEN (OLD.kind IN ('secret_change', 'rename', 'close_issue', 'reopen_issue', 'maintenance_campaign', 'featured_illustration', 'thread_move', 'community_app', 'app_link', 'app_connection', 'community_name'))
  EXECUTE FUNCTION wf_guard_owned_columns('@enrolled=governance-proposal/issue:', 'status',
    'payload.appliedAt', 'payload.appliedBy', 'payload.withdrawnAt', 'payload.supersededAt',
    'payload.rejectedAt', 'payload.closeReason');
