"""Full-length local credential storage through macOS Security.framework.

Only the dedicated service/account is accessible. No secret is passed to a
subprocess. Resident decrypt ACLs are reset rather than merged on reconnect.
"""

import ctypes

from .offers import ACCOUNT, ReaderError

SERVICE = "dynasty-gm.sleeper"
P = ctypes.c_void_p
U = ctypes.c_uint32
STATUS = ctypes.c_int32


class Attribute(ctypes.Structure):
    _fields_ = [("tag", U), ("length", U), ("data", P)]


class AttributeList(ctypes.Structure):
    _fields_ = [("count", U), ("attr", ctypes.POINTER(Attribute))]


def checked(status):
    if status != 0:
        raise ReaderError("Keychain setup did not finish. Unlock/allow the dedicated item and retry connect.")


class NativeKeychain:
    def __init__(self, security, core):
        self.security, self.core = security, core
        signatures = {
            "SecKeychainFindGenericPassword": [P, U, ctypes.c_char_p, U, ctypes.c_char_p,
                                               ctypes.POINTER(U), ctypes.POINTER(P), ctypes.POINTER(P)],
            "SecAccessCreate": [P, P, ctypes.POINTER(P)],
            "SecKeychainItemCopyAccess": [P, ctypes.POINTER(P)],
            "SecAccessCopySelectedACLList": [P, U, ctypes.POINTER(P)],
            "SecACLCopyContents": [P, ctypes.POINTER(P), ctypes.POINTER(P), ctypes.POINTER(ctypes.c_uint16)],
            "SecACLSetContents": [P, P, P, ctypes.c_uint16],
            "SecKeychainItemSetAccess": [P, P],
            "SecKeychainItemCreateFromContent": [U, ctypes.POINTER(AttributeList), U, P, P, P, ctypes.POINTER(P)],
            "SecKeychainItemModifyAttributesAndData": [P, ctypes.POINTER(AttributeList), U, P],
        }
        for name, args in signatures.items():
            function = getattr(security, name)
            function.argtypes, function.restype = args, STATUS
        for name, args, result in [
            ("CFStringCreateWithCString", [P, ctypes.c_char_p, U], P),
            ("CFArrayCreate", [P, ctypes.POINTER(P), ctypes.c_long, P], P),
            ("CFArrayGetCount", [P], ctypes.c_long),
            ("CFArrayGetValueAtIndex", [P, ctypes.c_long], P),
            ("CFRelease", [P], None),
        ]:
            function = getattr(core, name)
            function.argtypes, function.restype = args, result

    def release(self, ref):
        if ref:
            self.core.CFRelease(ref)

    def harden(self, access, empty, label):
        if not access.value:
            checked(-1)
        acls = P()
        try:
            checked(self.security.SecAccessCopySelectedACLList(access, 24, ctypes.byref(acls)))
            if not acls.value:
                checked(-1)
            count = self.core.CFArrayGetCount(acls)
            if not 1 <= count <= 100:
                checked(-1)
            for index in range(count):
                acl = self.core.CFArrayGetValueAtIndex(acls, index)
                if not acl:
                    checked(-1)
                apps, description, flags = P(), P(), ctypes.c_uint16()
                try:
                    checked(self.security.SecACLCopyContents(acl, ctypes.byref(apps),
                                                           ctypes.byref(description), ctypes.byref(flags)))
                    checked(self.security.SecACLSetContents(acl, empty, description.value or label,
                                                           flags.value | 0x0001))
                finally:
                    self.release(apps)
                    self.release(description)
        finally:
            self.release(acls)

    def store(self, token):
        secret = ctypes.create_string_buffer(token.encode("ascii"))
        service, account = SERVICE.encode(), ACCOUNT.encode()
        label, empty, item, access = None, None, P(), P()
        try:
            label = self.core.CFStringCreateWithCString(None, service, 0x08000100)
            empty = self.core.CFArrayCreate(None, None, 0, None)
            if not label or not empty:
                checked(-1)
            status = self.security.SecKeychainFindGenericPassword(
                None, len(service), service, len(account), account, None, None, ctypes.byref(item))
            if status == -25300:
                checked(self.security.SecAccessCreate(label, empty, ctypes.byref(access)))
                self.harden(access, empty, label)
                service_buffer, account_buffer = ctypes.create_string_buffer(service), ctypes.create_string_buffer(account)
                attrs = (Attribute * 2)(
                    Attribute(int.from_bytes(b"svce", "big"), len(service), ctypes.cast(service_buffer, P)),
                    Attribute(int.from_bytes(b"acct", "big"), len(account), ctypes.cast(account_buffer, P)))
                listing = AttributeList(2, attrs)
                checked(self.security.SecKeychainItemCreateFromContent(
                    int.from_bytes(b"genp", "big"), ctypes.byref(listing), len(token), secret,
                    None, access, ctypes.byref(item)))
            else:
                checked(status)
                if not item.value:
                    checked(-1)
                checked(self.security.SecKeychainItemCopyAccess(item, ctypes.byref(access)))
                self.harden(access, empty, label)
                checked(self.security.SecKeychainItemSetAccess(item, access))
                checked(self.security.SecKeychainItemModifyAttributesAndData(item, None, len(token), secret))
        finally:
            ctypes.memset(secret, 0, ctypes.sizeof(secret))  # best effort; Python string copies remain
            for ref in (access, item, empty, label):
                self.release(ref)


def store_session(token):
    try:
        security = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
        core = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        NativeKeychain(security, core).store(token)
    except ReaderError:
        raise
    except Exception:
        raise ReaderError("Native Keychain setup is unavailable. Retry connect locally on macOS.") from None
