import test from 'node:test'
import assert from 'node:assert/strict'
import { inquirySchema } from '../src/schemas/index.ts'
import { renderQuotationEmail } from '../src/emails/quotationEmail.ts'
import { quotationGuide } from '../src/lib/quotationGuide.ts'
test('international consultation contact numbers', () => {
    const form = {kind:'consultation',firstName:'QA',email:'qa@example.invalid',message:'Tokyo'}
    for (const phone of [undefined,'','0917 123 4567','+63 917-123-4567','+1 (202) 555-0100','+81 3 1234 5678'])
        assert.ok(inquirySchema.safeParse({...form,phone}).success,phone)
    for (const phone of ['abc','123','1234567890123456','1+222333444','+0 12345678','555-1234x'])
        assert.equal(inquirySchema.safeParse({...form,phone}).success,false,phone)
})
test('both quotation email formats explain booking and payment', () => {
    const {text,html}=renderQuotationEmail({number:'QA',title:'Tokyo',customerName:'QA',businessName:'AVENtures',siteUrl:'https://example.invalid',shareUrl:'https://example.invalid/quote',totalFormatted:'USD 100'})
    for (const body of [text,html]) {
        assert.ok(body.includes(quotationGuide))
        assert.doesNotMatch(body, /validity date|valid until/i)
        assert.ok(!body.includes('${'))
    }
})
