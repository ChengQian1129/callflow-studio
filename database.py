from flask_sqlalchemy import SQLAlchemy
from datetime import datetime, timezone
from sqlalchemy import event, inspect


db = SQLAlchemy()


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


class User(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    email = db.Column(db.String(120), unique=True, nullable=False)
    password_hash = db.Column(db.String(128), nullable=False)
    is_verified = db.Column(db.Boolean, default=False, nullable=False)
    role = db.Column(db.String(20), default='user', nullable=False)
    last_login_at = db.Column(db.DateTime, nullable=True)
    verification_token = db.Column(db.String(128), nullable=True)
    verification_expires_at = db.Column(db.DateTime, nullable=True)
    verification_sent_at = db.Column(db.DateTime, nullable=True)
    password_reset_token = db.Column(db.String(128), nullable=True)
    password_reset_expires_at = db.Column(db.DateTime, nullable=True)
    display_name = db.Column(db.String(120), nullable=True)
    locale = db.Column(db.String(10), nullable=True)
    notify_opt_in = db.Column(db.Boolean, default=True, nullable=False)
    password_changed_at = db.Column(db.DateTime, nullable=True)
    created_at = db.Column(db.DateTime, default=utcnow)
    cases = db.relationship('TestCase', backref='owner', lazy=True)

    def to_dict(self):
        return {
            'id': self.id,
            'email': self.email,
            'role': self.role,
            'is_verified': self.is_verified,
            'display_name': self.display_name,
            'locale': self.locale,
            'notify_opt_in': self.notify_opt_in,
            'created_at': self.created_at.isoformat() if self.created_at else None,
            'last_login_at': self.last_login_at.isoformat() if self.last_login_at else None,
        }


class ContentGrant(db.Model):
    """Explicit package entitlement; application roles never imply material access."""
    __tablename__ = 'content_grants'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False, index=True)
    package_scope = db.Column(db.String(160), nullable=False, index=True)
    capability = db.Column(db.String(80), nullable=False)
    granted_by = db.Column(db.String(160), nullable=False)
    eligibility_reference = db.Column(db.String(255), nullable=False)
    created_at = db.Column(db.DateTime, default=utcnow, nullable=False)
    expires_at = db.Column(db.DateTime, nullable=False)
    revoked_at = db.Column(db.DateTime, nullable=True)


class PublicCaseRelease(db.Model):
    """Reviewed public artifact, separate from legacy TestCase/source storage."""
    __tablename__ = 'public_case_releases'
    public_id = db.Column(db.String(80), primary_key=True)
    title = db.Column(db.String(255), nullable=False)
    content = db.Column(db.Text, nullable=False)
    content_sha256 = db.Column(db.String(64), nullable=False)
    provenance_reference = db.Column(db.Text, nullable=False)
    release_basis = db.Column(db.Text, nullable=False)
    approved_by = db.Column(db.String(160), nullable=False)
    approved_at = db.Column(db.DateTime, nullable=False)
    revoked_at = db.Column(db.DateTime, nullable=True)


class PublicCaseRevision(db.Model):
    """Append-only reviewed release snapshot under an existing canonical ID.

    The newest row is the selected version. Invalid/revoked newest rows deny
    reading; they never silently fall back to an older flow or overlay.
    """
    __tablename__ = 'public_case_revisions'
    id = db.Column(db.Integer, primary_key=True)
    public_case_id = db.Column(db.String(80), db.ForeignKey('public_case_releases.public_id'), nullable=False, index=True)
    parent_sha256 = db.Column(db.String(64), nullable=False)
    snapshot = db.Column(db.Text, nullable=False)
    snapshot_sha256 = db.Column(db.String(64), nullable=False, unique=True)
    created_at = db.Column(db.DateTime, default=utcnow, nullable=False)
    revoked_at = db.Column(db.DateTime, nullable=True)


@event.listens_for(PublicCaseRevision, 'before_update')
def keep_case_revisions_immutable(mapper, connection, target):
    state = inspect(target)
    if any(state.attrs[field].history.has_changes() for field in
           ('id', 'public_case_id', 'parent_sha256', 'snapshot', 'snapshot_sha256', 'created_at')):
        raise ValueError('Published Case revisions are immutable')


@event.listens_for(PublicCaseRevision, 'before_delete')
def keep_case_revision_history(mapper, connection, target):
    raise ValueError('Published Case revision history is immutable')


class PublicCaseOperationDetail(db.Model):
    """Protected source-operation overlay for one reviewed public action card."""
    __tablename__ = 'public_case_operation_details'
    public_action_id = db.Column(db.String(80), primary_key=True)
    public_case_id = db.Column(db.String(80), db.ForeignKey('public_case_releases.public_id'), nullable=False, index=True)
    package_scope = db.Column(db.String(160), nullable=False, index=True)
    source_object_id = db.Column(db.String(160), nullable=False)
    source_step_number = db.Column(db.Integer, nullable=False)
    source_member_sha256 = db.Column(db.String(64), nullable=False)
    content = db.Column(db.Text, nullable=False)
    content_sha256 = db.Column(db.String(64), nullable=False)
    created_at = db.Column(db.DateTime, default=utcnow, nullable=False)
    revoked_at = db.Column(db.DateTime, nullable=True)


@event.listens_for(PublicCaseOperationDetail, 'before_update')
def keep_published_operation_details_immutable(mapper, connection, target):
    """Operation source/provenance is append-only; revocation is the sole edit."""
    state = inspect(target)
    protected_fields = ('public_action_id', 'public_case_id', 'package_scope',
                        'source_object_id', 'source_step_number', 'source_member_sha256',
                        'content', 'content_sha256', 'created_at')
    if any(state.attrs[field].history.has_changes() for field in protected_fields):
        raise ValueError('Published operation details are immutable')


class ProtectedCaseAlias(db.Model):
    """Exact source names used only by an authorized source-name search."""
    __tablename__ = 'protected_case_aliases'
    id = db.Column(db.Integer, primary_key=True)
    public_case_id = db.Column(db.String(80), db.ForeignKey('public_case_releases.public_id'), nullable=False, index=True)
    package_scope = db.Column(db.String(160), nullable=False, index=True)
    source_object_id = db.Column(db.String(160), nullable=False)
    source_name = db.Column(db.Text, nullable=False)
    source_member_sha256 = db.Column(db.String(64), nullable=False)
    created_at = db.Column(db.DateTime, default=utcnow, nullable=False)
    revoked_at = db.Column(db.DateTime, nullable=True)


class MaterialRestriction(db.Model):
    """Sticky, server-owned lineage for managed derivatives; never client cleared."""
    __tablename__ = 'material_restrictions'
    resource_key = db.Column(db.String(240), primary_key=True)
    package_scope = db.Column(db.String(160), nullable=False)
    created_at = db.Column(db.DateTime, default=utcnow, nullable=False)


class TestCase(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False)
    name = db.Column(db.String(100), nullable=False)
    content = db.Column(db.Text, nullable=False)  # JSON string storing the case data
    is_public = db.Column(db.Boolean, default=False, nullable=False)
    conversation_id = db.Column(db.String(64), unique=True, nullable=False)
    created_at = db.Column(db.DateTime, default=utcnow)
    updated_at = db.Column(db.DateTime, default=utcnow, onupdate=utcnow)
    revision = db.Column(db.Integer, nullable=False, default=1, server_default='1')
    __mapper_args__ = {'version_id_col': revision}

    def to_dict(self):
        return {
            'id': self.id,
            'name': self.name,
            'content': self.content,
            'is_public': self.is_public,
            'conversation_id': self.conversation_id,
            'created_at': self.created_at.isoformat(),
            'updated_at': self.updated_at.isoformat(),
            'revision': self.revision,
        }


class CaseWriteOperation(db.Model):
    """Owner-bound acknowledgement, committed atomically with a Case write.

    Keep after Case deletion: reusing a key must never recreate deleted work.
    The response stores only save metadata, never another copy of Case content.
    """
    __tablename__ = 'case_write_operations'
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), primary_key=True)
    operation_id = db.Column(db.String(80), primary_key=True)
    request_sha256 = db.Column(db.String(64), nullable=False)
    case_id = db.Column(db.Integer, nullable=False)
    result_json = db.Column(db.Text, nullable=False)
    status_code = db.Column(db.Integer, nullable=False)
    created_at = db.Column(db.DateTime, default=utcnow, nullable=False)


class CaptureDescriptionDecisionRevision(db.Model):
    """Author decisions from a superseded private Case revision."""
    __tablename__ = 'capture_description_decision_revisions'
    case_id = db.Column(db.Integer, db.ForeignKey('test_case.id', ondelete='CASCADE'), primary_key=True)
    case_revision = db.Column(db.Integer, primary_key=True)
    asset_id = db.Column(db.String(32), primary_key=True)
    receipt_id = db.Column(db.String(64), primary_key=True)
    decisions_json = db.Column(db.Text, nullable=False)


class AuditLog(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, nullable=True)
    email = db.Column(db.String(120), nullable=True)
    action = db.Column(db.String(64), nullable=False)
    status = db.Column(db.String(32), nullable=False, default='success')
    message = db.Column(db.String(255), nullable=True)
    ip_address = db.Column(db.String(64), nullable=True)
    user_agent = db.Column(db.String(255), nullable=True)
    created_at = db.Column(db.DateTime, default=utcnow)

    def to_dict(self):
        return {
            'id': self.id,
            'user_id': self.user_id,
            'email': self.email,
            'action': self.action,
            'status': self.status,
            'message': self.message,
            'ip_address': self.ip_address,
            'user_agent': self.user_agent,
            'created_at': self.created_at.isoformat(),
        }


class ChatMessageLog(db.Model):
    __tablename__ = 'chat_messages'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False, index=True)
    conversation_id = db.Column(db.String(64), nullable=False, default='default', index=True)
    message_uid = db.Column(db.String(128), nullable=False)
    role = db.Column(db.String(16), nullable=False)
    content = db.Column(db.Text, nullable=False)
    context_snapshot = db.Column(db.Text, nullable=True)
    preview_snapshot = db.Column(db.Text, nullable=True)
    control_json = db.Column(db.Text, nullable=True)
    session_summary = db.Column(db.Text, nullable=True)
    history_summary = db.Column(db.Text, nullable=True)
    focus_summary = db.Column(db.Text, nullable=True)
    focus_ie = db.Column(db.Text, nullable=True)
    attachments = db.Column(db.Text, nullable=True)
    attachment_summary = db.Column(db.Text, nullable=True)
    message_data = db.Column(db.Text, nullable=True)
    sequence_number = db.Column(db.Integer, nullable=True)
    client_timestamp = db.Column(db.BigInteger, nullable=True)
    created_at = db.Column(db.DateTime, default=utcnow)

    __table_args__ = (
        db.UniqueConstraint('user_id', 'message_uid', name='uq_chat_msg_user_uid'),
    )

    def to_dict(self):
        return {
            'id': self.id,
            'message_uid': self.message_uid,
            'user_id': self.user_id,
            'conversation_id': self.conversation_id,
            'role': self.role,
            'content': self.content,
            'contextSnapshot': self.context_snapshot,
            'previewSnapshot': self.preview_snapshot,
            'controlJson': self.control_json,
            'sessionSummary': self.session_summary,
            'historySummary': self.history_summary,
            'focusSummary': self.focus_summary,
            'focusIE': self.focus_ie,
            'attachments': self.attachments,
            'attachmentSummary': self.attachment_summary,
            'data': self.message_data,
            'sequenceNumber': self.sequence_number,
            'timestamp': self.client_timestamp,
            'created_at': self.created_at.isoformat(),
        }


class AIPreviewHistory(db.Model):
    __tablename__ = 'ai_preview_history'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False, index=True)
    conversation_id = db.Column(db.String(64), nullable=False, default='default', index=True)
    preview_uid = db.Column(db.String(128), nullable=False)
    title = db.Column(db.String(255), nullable=True)
    steps = db.Column(db.Text, nullable=False)
    notes = db.Column(db.Text, nullable=True)
    natural_language = db.Column(db.Text, nullable=True)
    intent = db.Column(db.String(32), nullable=True)
    source = db.Column(db.String(32), nullable=False, default='chat')
    source_message_id = db.Column(db.String(128), nullable=True)
    source_message_index = db.Column(db.Integer, nullable=True)
    attachments = db.Column(db.Text, nullable=True)
    ie_suggestions = db.Column(db.Text, nullable=True)
    clarifying_questions = db.Column(db.Text, nullable=True)
    meta_payload = db.Column(db.Text, nullable=True)
    client_created_at = db.Column(db.String(64), nullable=True)
    created_at = db.Column(db.DateTime, default=utcnow)

    __table_args__ = (
        db.UniqueConstraint('user_id', 'preview_uid', name='uq_preview_user_uid'),
    )

    def to_dict(self):
        return {
            'id': self.id,
            'preview_uid': self.preview_uid,
            'user_id': self.user_id,
            'conversation_id': self.conversation_id,
            'title': self.title,
            'steps': self.steps,
            'notes': self.notes,
            'intent': self.intent,
            'source': self.source,
            'source_message_id': self.source_message_id,
            'source_message_index': self.source_message_index,
            'attachments': self.attachments,
            'created_at': self.created_at.isoformat(),
            'client_created_at': self.client_created_at,
        }


class AIConversation(db.Model):
    __tablename__ = 'ai_conversations'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False, index=True)
    conversation_id = db.Column(db.String(64), nullable=False, index=True)
    title = db.Column(db.String(160), nullable=True)
    summary = db.Column(db.Text, nullable=True)
    last_message_at = db.Column(db.DateTime, default=utcnow, nullable=False)
    last_intent = db.Column(db.String(32), nullable=True)
    message_count = db.Column(db.Integer, default=0, nullable=False)
    is_archived = db.Column(db.Boolean, default=False, nullable=False)
    created_at = db.Column(db.DateTime, default=utcnow)
    updated_at = db.Column(db.DateTime, default=utcnow, onupdate=utcnow)

    __table_args__ = (
        db.UniqueConstraint('user_id', 'conversation_id', name='uq_ai_conversations_user_conversation'),
    )

    def to_dict(self):
        return {
            'conversationId': self.conversation_id,
            'title': self.title,
            'summary': self.summary,
            'lastMessageAt': self.last_message_at.isoformat() if self.last_message_at else None,
            'lastIntent': self.last_intent,
            'messageCount': self.message_count,
            'isArchived': self.is_archived,
            'createdAt': self.created_at.isoformat() if self.created_at else None,
            'updatedAt': self.updated_at.isoformat() if self.updated_at else None,
        }


class PendingGeneration(db.Model):
    __tablename__ = 'pending_generations'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False, index=True)
    conversation_id = db.Column(db.String(64), nullable=False, index=True)
    response_message_id = db.Column(db.String(128), nullable=False)
    response_timestamp = db.Column(db.BigInteger, nullable=True)
    request_payload = db.Column(db.Text, nullable=False)
    auth_header = db.Column(db.Text, nullable=True)
    status = db.Column(db.String(32), default='pending', nullable=False, index=True)
    attempt_count = db.Column(db.Integer, default=0, nullable=False)
    last_error = db.Column(db.Text, nullable=True)
    last_attempt_at = db.Column(db.DateTime, nullable=True)
    created_at = db.Column(db.DateTime, default=utcnow)
    updated_at = db.Column(db.DateTime, default=utcnow, onupdate=utcnow)

    def to_dict(self):
        return {
            'id': self.id,
            'user_id': self.user_id,
            'conversation_id': self.conversation_id,
            'responseMessageId': self.response_message_id,
            'responseTimestamp': self.response_timestamp,
            'status': self.status,
            'attemptCount': self.attempt_count,
            'lastError': self.last_error,
            'lastAttemptAt': self.last_attempt_at.isoformat() if self.last_attempt_at else None,
            'createdAt': self.created_at.isoformat() if self.created_at else None,
            'updatedAt': self.updated_at.isoformat() if self.updated_at else None,
        }


class AIUpstreamModelStat(db.Model):
    __tablename__ = 'ai_upstream_model_stats'
    id = db.Column(db.Integer, primary_key=True)
    upstream_name = db.Column(db.String(80), nullable=False, index=True)
    upstream_host = db.Column(db.String(255), nullable=True, index=True)
    model = db.Column(db.String(128), nullable=False, index=True)
    mode = db.Column(db.String(16), nullable=True)
    total_calls = db.Column(db.Integer, default=0, nullable=False)
    success_calls = db.Column(db.Integer, default=0, nullable=False)
    failure_calls = db.Column(db.Integer, default=0, nullable=False)
    last_status = db.Column(db.Integer, nullable=True)
    last_error = db.Column(db.Text, nullable=True)
    last_elapsed_ms = db.Column(db.Integer, nullable=True)
    last_at = db.Column(db.DateTime, nullable=True)
    created_at = db.Column(db.DateTime, default=utcnow)
    updated_at = db.Column(db.DateTime, default=utcnow, onupdate=utcnow)

    __table_args__ = (
        db.UniqueConstraint('upstream_name', 'model', 'mode', name='uq_ai_upstream_model_stats_key'),
    )

    def to_dict(self):
        return {
            'upstreamName': self.upstream_name,
            'upstreamHost': self.upstream_host,
            'model': self.model,
            'mode': self.mode,
            'totalCalls': self.total_calls,
            'successCalls': self.success_calls,
            'failureCalls': self.failure_calls,
            'lastStatus': self.last_status,
            'lastError': self.last_error,
            'lastElapsedMs': self.last_elapsed_ms,
            'lastAt': self.last_at.isoformat() if self.last_at else None,
            'updatedAt': self.updated_at.isoformat() if self.updated_at else None,
        }


class AIUpstreamMinuteStat(db.Model):
    __tablename__ = 'ai_upstream_minute_stats'
    id = db.Column(db.Integer, primary_key=True)
    upstream_name = db.Column(db.String(80), nullable=False, index=True)
    upstream_host = db.Column(db.String(255), nullable=True, index=True)
    model = db.Column(db.String(128), nullable=False, index=True)
    mode = db.Column(db.String(16), nullable=True)
    bucket_start = db.Column(db.DateTime, nullable=False, index=True)
    total_calls = db.Column(db.Integer, default=0, nullable=False)
    success_calls = db.Column(db.Integer, default=0, nullable=False)
    failure_calls = db.Column(db.Integer, default=0, nullable=False)
    elapsed_sum_ms = db.Column(db.Integer, default=0, nullable=False)
    elapsed_count = db.Column(db.Integer, default=0, nullable=False)
    updated_at = db.Column(db.DateTime, default=utcnow, onupdate=utcnow)

    __table_args__ = (
        db.UniqueConstraint('upstream_name', 'model', 'mode', 'bucket_start', name='uq_ai_upstream_minute_stats_key'),
    )


class AIUpstreamErrorEvent(db.Model):
    __tablename__ = 'ai_upstream_errors'
    id = db.Column(db.Integer, primary_key=True)
    upstream_name = db.Column(db.String(80), nullable=True, index=True)
    upstream_host = db.Column(db.String(255), nullable=True, index=True)
    model = db.Column(db.String(128), nullable=True, index=True)
    mode = db.Column(db.String(16), nullable=True)
    url = db.Column(db.String(1024), nullable=True)
    stage = db.Column(db.String(64), nullable=False)
    status = db.Column(db.Integer, nullable=True)
    elapsed_ms = db.Column(db.Integer, nullable=True)
    message = db.Column(db.Text, nullable=True)
    request_id = db.Column(db.String(128), nullable=True, index=True)
    created_at = db.Column(db.DateTime, default=utcnow, index=True)

    def to_dict(self):
        return {
            'id': self.id,
            'upstreamName': self.upstream_name,
            'upstreamHost': self.upstream_host,
            'model': self.model,
            'mode': self.mode,
            'url': self.url,
            'stage': self.stage,
            'status': self.status,
            'elapsedMs': self.elapsed_ms,
            'message': self.message,
            'requestId': self.request_id,
            'createdAt': self.created_at.isoformat() if self.created_at else None,
        }


class AIUpstreamModelCatalog(db.Model):
    __tablename__ = 'ai_upstream_model_catalog'
    id = db.Column(db.Integer, primary_key=True)
    upstream_name = db.Column(db.String(80), nullable=False, unique=True, index=True)
    upstream_host = db.Column(db.String(255), nullable=True)
    mode = db.Column(db.String(16), nullable=True)
    models_json = db.Column(db.Text, nullable=False, default='[]')
    updated_at = db.Column(db.DateTime, default=utcnow, onupdate=utcnow, index=True)
    created_at = db.Column(db.DateTime, default=utcnow)

    def to_dict(self):
        return {
            'upstreamName': self.upstream_name,
            'upstreamHost': self.upstream_host,
            'mode': self.mode,
            'models': self.models_json,
            'updatedAt': self.updated_at.isoformat() if self.updated_at else None,
        }


class AppSetting(db.Model):
    __tablename__ = 'app_settings'
    key = db.Column(db.String(80), primary_key=True)
    value = db.Column(db.Text, nullable=False, default='')
    updated_at = db.Column(db.DateTime, default=utcnow, onupdate=utcnow)

    def to_dict(self):
        return {
            'key': self.key,
            'updatedAt': self.updated_at.isoformat() if self.updated_at else None,
        }
