import ctypes
import importlib
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import fixtures  # noqa: F401  (points config at the synthetic test league)


class Fn:
    def __init__(self, callback):
        self.callback = callback

    def __call__(self, *args):
        return self.callback(*args)


def output(pointer, value):
    ctypes.cast(pointer, ctypes.POINTER(ctypes.c_void_p))[0] = value


class NativeTests(unittest.TestCase):
    def setUp(self):
        self.module = importlib.import_module("sleeper_local.keychain_store")
        self.events = []
        self.existing = False
        self.failure = 0
        self.secret = "synthetic-" + "x" * 600
        def find(keychain, slen, service, alen, account, length, data, item):
            self.assertIsNone(length)
            self.assertIsNone(data)
            self.assertEqual(service[:slen], b"dynasty-gm.sleeper")
            self.assertEqual(account[:alen], b"manager_l")
            if self.existing:
                output(item, 101)
                return 0
            return -25300
        def access(*args):
            output(args[-1], 102)
            return 0
        def selected(ref, tag, result):
            self.assertEqual(tag, 24)
            output(result, 103)
            return 0
        def contents(acl, apps, description, flags):
            output(apps, 104)
            output(description, 105)
            ctypes.cast(flags, ctypes.POINTER(ctypes.c_uint16))[0] = 2
            return 0
        def set_contents(acl, apps, description, flags):
            self.assertEqual(apps, 106)  # non-NULL empty array, never any-app access
            self.assertEqual(flags, 3)
            self.events.append(("acl", acl))
            return self.failure
        def set_access(item, access_ref):
            self.events.append(("access", item.value))
            return 0
        def create(kind, attrs, length, data, keychain, access_ref, item):
            self.assertEqual(kind, int.from_bytes(b"genp", "big"))
            attributes = ctypes.cast(attrs, ctypes.POINTER(self.module.AttributeList)).contents
            self.assertEqual(attributes.count, 2)
            values = {attributes.attr[i].tag: ctypes.string_at(attributes.attr[i].data, attributes.attr[i].length)
                      for i in range(2)}
            self.assertEqual(values, {int.from_bytes(b"svce", "big"): b"dynasty-gm.sleeper",
                                      int.from_bytes(b"acct", "big"): b"manager_l"})
            self.assertEqual(ctypes.string_at(data, length).decode(), self.secret)
            self.events.append(("create", length))
            output(item, 101)
            return 0
        def modify(item, attrs, length, data):
            self.assertIsNone(attrs)
            self.assertEqual(ctypes.string_at(data, length).decode(), self.secret)
            self.events.append(("modify", length))
            return 0
        self.security = SimpleNamespace(**{name: Fn(fn) for name, fn in {
            "SecKeychainFindGenericPassword": find, "SecAccessCreate": access,
            "SecKeychainItemCopyAccess": access, "SecAccessCopySelectedACLList": selected,
            "SecACLCopyContents": contents, "SecACLSetContents": set_contents,
            "SecKeychainItemSetAccess": set_access, "SecKeychainItemCreateFromContent": create,
            "SecKeychainItemModifyAttributesAndData": modify,
        }.items()})
        self.core = SimpleNamespace(**{name: Fn(fn) for name, fn in {
            "CFStringCreateWithCString": lambda *a: 107,
            "CFArrayCreate": lambda allocator, values, count, callbacks: 106 if count == 0 else None,
            "CFArrayGetCount": lambda *a: 2,
            "CFArrayGetValueAtIndex": lambda array, index: 110 + index,
            "CFRelease": lambda *a: None,
        }.items()})

    def write(self):
        self.module.NativeKeychain(self.security, self.core).store(self.secret)

    def test_new_item_receives_full_secret_and_empty_trust(self):
        self.write()
        self.assertEqual(self.events, [("acl", 110), ("acl", 111), ("create", len(self.secret))])

    def test_existing_item_resets_all_decrypt_acls_before_secret_update(self):
        self.existing = True
        self.write()
        self.assertEqual(self.events, [("acl", 110), ("acl", 111), ("access", 101),
                                      ("modify", len(self.secret))])

    def test_acl_failure_never_writes_token(self):
        self.existing = True
        self.failure = -1
        with self.assertRaises(self.module.ReaderError):
            self.write()
        self.assertFalse(any(event[0] in ("modify", "create") for event in self.events))

    def test_lookup_errors_and_missing_acls_fail_closed(self):
        self.security.SecKeychainFindGenericPassword = Fn(lambda *a: -1)
        with self.assertRaises(self.module.ReaderError):
            self.write()
        self.assertEqual(self.events, [])
        self.setUp()
        self.core.CFArrayGetCount = Fn(lambda *a: 0)
        with self.assertRaises(self.module.ReaderError):
            self.write()
        self.assertEqual(self.events, [])

    def test_unavailable_framework_has_static_error(self):
        with patch.object(self.module.ctypes, "CDLL", side_effect=OSError("synthetic-secret")):
            with self.assertRaises(self.module.ReaderError) as error:
                self.module.store_session(self.secret)
        self.assertNotIn("synthetic-secret", str(error.exception))


if __name__ == "__main__":
    unittest.main()
