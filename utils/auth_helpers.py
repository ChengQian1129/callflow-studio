"""Authentication helpers: JWT issue/decode, decorators, admin check."""
import datetime
from functools import wraps
from typing import Optional

import jwt
from flask import current_app, request, jsonify, has_request_context, g

from database import User


def utcnow() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)


def issue_jwt_for_user_id(user_id: int, *, ttl_hours: int | None = 24) -> str:
    claims = {
        'user_id': int(user_id),
        'iat': utcnow(),
    }
    if ttl_hours is not None:
        claims['exp'] = claims['iat'] + datetime.timedelta(hours=ttl_hours)
    token = jwt.encode(claims, current_app.config['SECRET_KEY'], algorithm="HS256")
    if isinstance(token, bytes):
        return token.decode('utf-8')
    return token


def _extract_request_token() -> Optional[str]:
    auth_header = request.headers.get('Authorization', '')
    if auth_header.startswith('Bearer '):
        return auth_header.split(' ', 1)[1]
    # Browser navigation/downloads cannot attach Bearer headers. The same
    # signed credential is accepted only for safe reads; writes still require
    # an explicit Authorization header. This is not a separate entitlement.
    if request.method in ('GET', 'HEAD'):
        return request.cookies.get('callflow_session')
    return None


def set_read_session(response, token, *, max_age=24 * 60 * 60):
    response.set_cookie('callflow_session', token, httponly=True,
                        secure=request.is_secure, samesite='Strict',
                        max_age=max_age, path='/')
    response.headers['Cache-Control'] = 'no-store'
    return response


def _decode_user_from_request() -> User:
    token = _extract_request_token()
    if not token:
        raise ValueError('Token is missing!')
    data = jwt.decode(token, current_app.config['SECRET_KEY'], algorithms=["HS256"])
    user = User.query.filter_by(id=data['user_id']).first()
    if not user:
        raise ValueError('User not found')
    # Revoke tokens issued before password change
    if user.password_changed_at and data.get('iat'):
        issued_at = datetime.datetime.fromtimestamp(data['iat'], tz=datetime.timezone.utc).replace(tzinfo=None)
        if issued_at < user.password_changed_at:
            raise ValueError('Token revoked due to password change')
    return user


def resolve_optional_user() -> Optional[User]:
    try:
        return _decode_user_from_request()
    except Exception:
        return None


def token_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        try:
            current_user = _decode_user_from_request()
            if has_request_context():
                g.auth_user_id = getattr(current_user, 'id', None)
                g.auth_user_email = getattr(current_user, 'email', None)
        except ValueError as err:
            return jsonify({'message': str(err)}), 401
        except Exception:
            return jsonify({'message': 'Token is invalid!', 'error': 'Token is invalid'}), 401
        return f(current_user, *args, **kwargs)
    return decorated


def ensure_admin(user: User):
    if not user or user.role != 'admin':
        return jsonify({'message': 'Admin access required'}), 403
    return None
