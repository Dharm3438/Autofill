import unittest
from unittest import mock

from app.core.config import settings
from app.services import whatsapp as wa


class TemplatePayloadTest(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.multiple(settings, MSG91_AUTHKEY="key", MSG91_WHATSAPP_NUMBER="9876543210")
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_numbers_get_india_code(self):
        self.assertEqual(wa.wa_number("98765 43210"), "919876543210")
        self.assertEqual(wa.wa_number("919876543210"), "919876543210")
        self.assertEqual(wa.wa_number(None), "")

    def test_document_header_and_body_variables(self):
        p = wa.template_payload("dealer_update", "9123456789", language="mr",
                                body=["Om Traders", 12], document_url="https://r2/x.pdf", filename="plan.pdf")
        self.assertEqual(p["integrated_number"], "919876543210")
        tpl = p["payload"]["template"]
        self.assertEqual(tpl["name"], "dealer_update")
        self.assertEqual(tpl["language"]["code"], "mr")
        entry = tpl["to_and_components"][0]
        self.assertEqual(entry["to"], ["919123456789"])
        self.assertEqual(entry["components"]["header_1"],
                         {"type": "document", "value": "https://r2/x.pdf", "filename": "plan.pdf"})
        self.assertEqual(entry["components"]["body_1"], {"type": "text", "value": "Om Traders"})
        self.assertEqual(entry["components"]["body_2"], {"type": "text", "value": "12"})

    def test_variables_lose_line_breaks_meta_refuses(self):
        p = wa.template_payload("t", "9123456789", language="mr", body=["a\nb\t c        d"])
        value = p["payload"]["template"]["to_and_components"][0]["components"]["body_1"]["value"]
        self.assertNotIn("\n", value)
        self.assertNotIn("    ", value)

    def test_missing_key_is_an_error(self):
        with mock.patch.object(settings, "MSG91_AUTHKEY", ""):
            with self.assertRaises(wa.WhatsAppNotConfigured):
                wa.activated_numbers()


if __name__ == "__main__":
    unittest.main()
