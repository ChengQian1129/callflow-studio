"""Auth blueprint: registration, login, password management, email verification."""
import datetime
from typing import Optional

import jwt as pyjwt
from flask import Blueprint, request, jsonify, Response

from database import db, User
from utils.auth_helpers import (
    utcnow,
    issue_jwt_for_user_id,
    token_required,
    ensure_admin,
    set_read_session,
)

auth_bp = Blueprint('auth', __name__)


def _normalize_email(value: Optional[str]) -> str:
    return (value or '').strip().lower()


def _get_auth_config(key: str):
    """Lazy import of config from server module to avoid circular imports."""
    import server
    return getattr(server, key)


@auth_bp.route('/api/auth/register', methods=['POST'])
def register():
    import server
    if not server.consume_auth_rate_limit('register'):
        return server.auth_rate_limit_response('register')
    data = request.get_json(silent=True) or {}
    email = _normalize_email(data.get('email'))
    password = data.get('password')
    if not email or not password:
        return jsonify({'message': 'Email and password are required'}), 400
    ok, error_msg = server.validate_password_strength(password)
    if not ok:
        return jsonify({'message': error_msg}), 400
    if server.REQUIRE_EMAIL_VERIFICATION and not server.email_service_configured():
        return jsonify({'message': 'Email service is not configured.'}), 503
    wants_verification = bool(server.REQUIRE_EMAIL_VERIFICATION and server.email_service_configured())

    existing = User.query.filter_by(email=email).first()
    if existing:
        if existing.is_verified:
            return jsonify({'message': 'User already exists'}), 409
        if not wants_verification:
            existing.is_verified = True
            existing.verification_token = None
            existing.verification_expires_at = None
            existing.verification_sent_at = None
            db.session.commit()
            return jsonify({'message': 'Account activated. You can now log in.'}), 200
        return jsonify({'message': 'Account pending verification. Please check your inbox or request a new verification email.'}), 409

    hashed_password = server.bcrypt.generate_password_hash(password).decode('utf-8')
    new_user = User(email=email, password_hash=hashed_password, is_verified=not wants_verification)
    if email in server.BOOTSTRAP_ADMIN_EMAILS:
        new_user.role = 'admin'
    if wants_verification:
        server.issue_verification_token(new_user)
    try:
        db.session.add(new_user)
        db.session.flush()
        if wants_verification:
            server.send_verification_email(new_user)
        db.session.commit()
        server.log_audit_event('register', email, new_user, status='success')
    except Exception as exc:
        db.session.rollback()
        server.app.logger.error("Registration failed: %s", type(exc).__name__)
        server.log_audit_event('register', email, None, status='error', message=str(exc))
        if wants_verification:
            return jsonify({'message': 'Unable to send verification email. Please try again later.'}), 500
        return jsonify({'message': 'Unable to complete registration. Please try again later.'}), 500

    if wants_verification:
        return jsonify({'message': 'Registration successful. Please verify your email to activate your account.'}), 201
    return jsonify({'message': 'Registration successful. You can now log in.'}), 201


@auth_bp.route('/api/auth/verify', methods=['GET', 'POST'])
def verify_email():
    import server
    wants_html = bool(
        request.method == 'GET'
        and request.accept_mimetypes is not None
        and request.accept_mimetypes.accept_html
        and request.accept_mimetypes.best in ('text/html', 'application/xhtml+xml')
    )

    def html_response(title: str, message: str, status: int):
        frontend = (server.FRONTEND_BASE_URL or '').strip() or '/'
        safe_title = (title or 'CallFlow').replace('<', '&lt;').replace('>', '&gt;')
        safe_message = (message or '').replace('<', '&lt;').replace('>', '&gt;')
        safe_frontend = frontend.replace('"', '%22')
        body = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><title>{safe_title}</title>
<style>body{{font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a}}.card{{max-width:640px;margin:10vh auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px}}.title{{font-size:18px;font-weight:700;margin:0 0 10px}}a{{color:#2563eb}}.btn{{display:inline-block;margin-top:14px;padding:10px 12px;border-radius:10px;border:1px solid #bfdbfe;background:#eff6ff}}</style>
</head><body><div class="card"><div class="title">{safe_title}</div><div class="msg">{safe_message}</div><a class="btn" href="{safe_frontend}">Return to CallFlow</a></div></body></html>"""
        return Response(body, status=status, content_type='text/html; charset=utf-8')

    if request.method == 'GET':
        token = request.args.get('token', '').strip()
        email = _normalize_email(request.args.get('email', ''))
    else:
        payload = request.get_json(silent=True) or {}
        token = (payload.get('token') or '').strip()
        email = _normalize_email(payload.get('email'))

    if not token:
        msg = 'Verification token is required.'
        return html_response('Verification Failed', msg, 400) if wants_html else (jsonify({'message': msg}), 400)

    query = User.query.filter_by(verification_token=token)
    if email:
        query = query.filter_by(email=email)
    user = query.first()
    if not user:
        msg = 'Invalid verification token.'
        return html_response('Verification Failed', msg, 400) if wants_html else (jsonify({'message': msg}), 400)
    if user.is_verified:
        msg = 'Account already verified.'
        return html_response('Already Verified', msg, 200) if wants_html else (jsonify({'message': msg}), 200)
    if user.verification_expires_at and utcnow() > user.verification_expires_at:
        msg = 'Verification token has expired. Please request a new email.'
        return html_response('Verification Failed', msg, 400) if wants_html else (jsonify({'message': msg}), 400)

    user.is_verified = True
    user.verification_token = None
    user.verification_sent_at = None
    user.verification_expires_at = None
    db.session.commit()
    server.log_audit_event('verify_email', user.email, user, status='success')
    msg = 'Email verified successfully. You can now log in.'
    return html_response('Email Verified', msg, 200) if wants_html else (jsonify({'message': msg}), 200)


@auth_bp.route('/api/auth/resend-verification', methods=['POST'])
def resend_verification():
    import server
    if not server.consume_auth_rate_limit('resend_verification'):
        return server.auth_rate_limit_response('resend_verification')
    data = request.get_json(silent=True) or {}
    email = _normalize_email(data.get('email'))
    if not email:
        return jsonify({'message': 'Email is required.'}), 400
    if not server.REQUIRE_EMAIL_VERIFICATION:
        return jsonify({'message': 'Email verification is not required for this environment.'}), 400
    if not server.email_service_configured():
        return jsonify({'message': 'Email verification service is not configured.'}), 503

    user = User.query.filter_by(email=email).first()
    generic_payload = {'message': 'If the account exists, a verification email has been sent.'}
    if not user:
        return jsonify(generic_payload), 200
    if user.is_verified:
        return jsonify({'message': 'Account is already verified.'}), 200

    now = utcnow()
    if user.verification_sent_at and (now - user.verification_sent_at).total_seconds() < server.EMAIL_RESEND_INTERVAL_SECS:
        return jsonify({'message': 'Verification email recently sent. Please wait before requesting again.'}), 429

    server.issue_verification_token(user)
    try:
        db.session.flush()
        server.send_verification_email(user)
        db.session.commit()
        server.log_audit_event('resend_verification', user.email, user, status='success')
    except Exception as exc:
        db.session.rollback()
        server.app.logger.error("Resend verification failed: %s", type(exc).__name__)
        server.log_audit_event('resend_verification', user.email, user, status='error', message=str(exc))
        return jsonify({'message': 'Unable to resend verification email. Please try again later.'}), 500
    return jsonify({'message': 'Verification email sent.'}), 200


@auth_bp.route('/api/auth/login', methods=['POST'])
def login():
    import server
    if not server.consume_auth_rate_limit('login'):
        return server.auth_rate_limit_response('login')
    data = request.get_json(silent=True) or {}
    email = _normalize_email(data.get('email'))
    password = data.get('password')
    if not email or not password:
        return jsonify({'message': 'Email and password are required'}), 400

    user = User.query.filter_by(email=email).first()
    if not user or not server.bcrypt.check_password_hash(user.password_hash, password):
        server.log_audit_event('login', email, user, status='error', message='Invalid credentials')
        return jsonify({'message': 'Invalid credentials'}), 401
    if not user.is_verified:
        server.log_audit_event('login', email, user, status='error', message='Email unverified')
        return jsonify({'message': 'Email not verified. Please verify your account before logging in.'}), 403

    if (user.email or '').strip().lower() in server.BOOTSTRAP_ADMIN_EMAILS and user.role != 'admin':
        user.role = 'admin'
    user.last_login_at = utcnow()
    db.session.commit()

    token = issue_jwt_for_user_id(user.id)
    server.log_audit_event('login', email, user, status='success')
    response = jsonify({'message': 'Login successful', 'token': token, 'user': user.to_dict()})
    return set_read_session(response, token), 200


@auth_bp.route('/api/auth/me', methods=['GET'])
@token_required
def me(current_user):
    # Refresh a browser read cookie when an existing Bearer login is restored.
    return set_read_session(jsonify({'user': current_user.to_dict()}),
                            issue_jwt_for_user_id(current_user.id)), 200


@auth_bp.route('/api/auth/logout', methods=['POST'])
def logout():
    response = jsonify({'message': 'Logged out'})
    response.delete_cookie('callflow_session', path='/', httponly=True, samesite='Strict')
    response.headers['Cache-Control'] = 'no-store'
    return response


@auth_bp.route('/api/auth/profile', methods=['PUT'])
@token_required
def update_profile(current_user):
    import server
    data = request.get_json(silent=True) or {}
    allowed_updates = 0
    for key in server.PROFILE_ALLOWED_FIELDS:
        if key in data:
            value = data[key]
            if key == 'notify_opt_in':
                value = bool(value)
            setattr(current_user, key, value)
            allowed_updates += 1
    if not allowed_updates:
        return jsonify({'message': 'No valid profile fields provided.'}), 400
    db.session.commit()
    server.log_audit_event('update_profile', current_user.email, current_user, status='success')
    return jsonify({'user': current_user.to_dict()}), 200


@auth_bp.route('/api/auth/change-password', methods=['POST'])
@token_required
def change_password(current_user):
    import server
    data = request.get_json(silent=True) or {}
    current_pw = data.get('current_password')
    new_pw = data.get('new_password')
    if not current_pw or not new_pw:
        return jsonify({'message': 'Current and new passwords are required.'}), 400
    if not server.bcrypt.check_password_hash(current_user.password_hash, current_pw):
        server.log_audit_event('change_password', current_user.email, current_user, status='error', message='Incorrect password')
        return jsonify({'message': 'Current password is incorrect.'}), 400
    ok, error_msg = server.validate_password_strength(new_pw)
    if not ok:
        return jsonify({'message': error_msg}), 400
    current_user.password_hash = server.bcrypt.generate_password_hash(new_pw).decode('utf-8')
    current_user.password_changed_at = utcnow()
    db.session.commit()
    server.log_audit_event('change_password', current_user.email, current_user, status='success')
    return jsonify({'message': 'Password updated.'}), 200


@auth_bp.route('/api/auth/forgot-password', methods=['POST'])
def forgot_password():
    import server
    if not server.consume_auth_rate_limit('forgot_password'):
        return server.auth_rate_limit_response('forgot_password')
    data = request.get_json(silent=True) or {}
    email = _normalize_email(data.get('email'))
    if not email:
        return jsonify({'message': 'Email is required.'}), 400
    if not server.email_service_configured():
        return jsonify({'message': 'Email service is not configured.'}), 503
    user = User.query.filter_by(email=email).first()
    generic = jsonify({'message': 'If the account exists, password reset instructions have been sent.'})
    if not user:
        return generic, 200
    server.issue_password_reset_token(user)
    try:
        db.session.flush()
        server.send_password_reset_email(user)
        db.session.commit()
        server.log_audit_event('forgot_password', email, user, status='success')
    except Exception as exc:
        db.session.rollback()
        server.app.logger.error("Failed to send password reset email: %s", type(exc).__name__)
        server.log_audit_event('forgot_password', email, user, status='error', message=str(exc))
        return jsonify({'message': 'Unable to send reset email.'}), 500
    return generic, 200


@auth_bp.route('/reset-password', methods=['GET'])
def reset_password_page():
    import server
    import html as html_mod
    raw_token = request.args.get('token') or request.args.get('resetToken') or ''
    token = str(raw_token).strip()
    email = _normalize_email(request.args.get('email'))
    frontend = (server.FRONTEND_BASE_URL or '').strip() or '/'
    safe_frontend = frontend.replace('"', '%22')
    token_value = html_mod.escape(token, quote=True)
    email_value = html_mod.escape(email or '', quote=True)
    body = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Reset Password</title>
  <style>
    body {{ font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif; background:#f8fafc; color:#0f172a; }}
    .card {{ max-width: 640px; margin: 10vh auto; background:#fff; border:1px solid #e2e8f0; border-radius: 12px; padding: 20px; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08);}}
    .title {{ font-size: 18px; font-weight: 700; margin: 0 0 10px; }}
    label {{ display:block; font-size: 13px; margin-top: 12px; color:#334155; }}
    input {{ width:100%; padding: 10px 12px; border:1px solid #cbd5e1; border-radius: 10px; font-size: 14px; }}
    button {{ margin-top: 14px; padding: 10px 12px; border-radius: 10px; border: 1px solid #bfdbfe; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; }}
    button:disabled {{ opacity: 0.6; cursor: not-allowed; }}
    .hint {{ margin-top: 10px; font-size: 12px; color:#64748b; }}
    .status {{ margin-top: 12px; padding: 10px 12px; border-radius: 10px; font-size: 13px; white-space: pre-wrap; }}
    .ok {{ background:#ecfdf5; border:1px solid #a7f3d0; color:#065f46; }}
    .bad {{ background:#fff7ed; border:1px solid #fed7aa; color:#7c2d12; }}
    a {{ color: #2563eb; text-decoration: none; }}
    a:hover {{ text-decoration: underline; }}
  </style>
</head>
<body>
  <div class="card">
    <div class="title">Reset your password</div>
    <form id="resetForm">
      <label>Token</label>
      <input id="token" name="token" type="text" value="{token_value}" placeholder="Paste the reset token from your email" required />
      <label>Email (optional)</label>
      <input id="email" name="email" type="email" value="{email_value}" placeholder="name@example.com" />
      <label>New password</label>
      <input id="new_password" name="new_password" type="password" placeholder="Enter a new password" required />
      <button id="submitBtn" type="submit">Reset Password</button>
      <div class="hint">This page posts to <code>/api/auth/reset-password</code>. After success, return to the app to log in.</div>
      <div id="status" class="status" style="display:none;"></div>
    </form>
    <p class="hint"><a href="{safe_frontend}">Return to CallFlow</a></p>
  </div>
  <script>
    (function() {{
      var form = document.getElementById('resetForm');
      var status = document.getElementById('status');
      var submitBtn = document.getElementById('submitBtn');
      function show(text, ok) {{
        status.style.display = 'block';
        status.className = 'status ' + (ok ? 'ok' : 'bad');
        status.textContent = text;
      }}
      form.addEventListener('submit', function(e) {{
        e.preventDefault();
        submitBtn.disabled = true;
        status.style.display = 'none';
        var token = document.getElementById('token').value.trim();
        var email = document.getElementById('email').value.trim();
        var newPassword = document.getElementById('new_password').value;
        fetch('/api/auth/reset-password', {{
          method: 'POST',
          headers: {{ 'Content-Type': 'application/json' }},
          body: JSON.stringify({{ token: token, email: email || undefined, new_password: newPassword }})
        }}).then(function(resp) {{
          return resp.json().catch(function() {{ return {{}}; }}).then(function(body) {{
            return {{ ok: resp.ok, status: resp.status, body: body }};
          }});
        }}).then(function(result) {{
          var message = (result.body && result.body.message) ? String(result.body.message) : ('HTTP ' + result.status);
          show(message, result.ok);
        }}).catch(function(err) {{
          show('Request failed: ' + (err && err.message ? err.message : String(err)), false);
        }}).finally(function() {{
          submitBtn.disabled = false;
        }});
      }});
    }})();
  </script>
</body>
</html>"""
    return Response(body, status=200, content_type='text/html; charset=utf-8')


@auth_bp.route('/api/auth/reset-password', methods=['POST'])
def reset_password():
    import server
    data = request.get_json(silent=True) or {}
    token = (data.get('token') or '').strip()
    new_password = data.get('new_password')
    if not token or not new_password:
        return jsonify({'message': 'Token and new password are required.'}), 400
    user = User.query.filter_by(password_reset_token=token).first()
    if not user:
        return jsonify({'message': 'Invalid or expired token.'}), 400
    if user.password_reset_expires_at and utcnow() > user.password_reset_expires_at:
        return jsonify({'message': 'Token has expired.'}), 400
    ok, error_msg = server.validate_password_strength(new_password)
    if not ok:
        return jsonify({'message': error_msg}), 400
    user.password_hash = server.bcrypt.generate_password_hash(new_password).decode('utf-8')
    user.password_changed_at = utcnow()
    user.password_reset_token = None
    user.password_reset_expires_at = None
    db.session.commit()
    server.log_audit_event('reset_password', user.email, user, status='success')
    return jsonify({'message': 'Password reset successful.'}), 200
