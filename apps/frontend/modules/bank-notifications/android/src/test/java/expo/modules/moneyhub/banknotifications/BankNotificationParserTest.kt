package expo.modules.moneyhub.banknotifications

import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class BankNotificationParserTest {
  private val captureDate = "2026-11-28"

  @Test fun readsPixAmountsAndDirection() {
    val credit = BankNotificationParser.capture("Pix recebido\nR$ 1.250,50 de Ana", captureDate, false)!!.getJSONObject("movement")
    assertEquals("INCOME", credit.getString("kind"))
    assertEquals("125050", credit.getString("amountCents"))
    assertEquals("Ana", credit.getString("description"))
    assertEquals(captureDate, credit.getString("date"))
    val debit = BankNotificationParser.capture("Você enviou um Pix de R$ 84,90 para Mercado", captureDate, false)!!.getJSONObject("movement")
    assertEquals("EXPENSE", debit.getString("kind"))
    assertEquals("8490", debit.getString("amountCents"))
  }

  @Test fun recognizesCompletedChargesAndDistinguishesCreditFromDebit() {
    val credit = BankNotificationParser.capture("Compra aprovada no cartão final 1234\nR$ 180,00 em Loja em 3x", captureDate, false)!!
    assertEquals("1234", credit.getString("cardDigits"))
    assertEquals("CARD_PURCHASE", credit.getJSONObject("movement").getString("kind"))
    assertEquals(3, credit.getJSONObject("movement").getInt("installments"))
    val debit = BankNotificationParser.capture("Compra aprovada no cartão de débito\nR$ 15,00 em Loja", captureDate, false)!!
    assertEquals("EXPENSE", debit.getJSONObject("movement").getString("kind"))
    val bill = BankNotificationParser.capture("Pagamento de fatura confirmado de R$ 180,00 com vencimento em 10/12/2026", captureDate, false)!!
    assertEquals("CARD_PAYMENT", bill.getJSONObject("movement").getString("kind"))
    assertEquals(captureDate, bill.getJSONObject("movement").getString("date"))
    assertEquals("2026-12-10", bill.getString("statementDate"))
    val boleto = BankNotificationParser.capture("Boleto pago no valor de R$ 80,00 em 27/11/2026", captureDate, false)!!
    assertEquals("EXPENSE", boleto.getJSONObject("movement").getString("kind"))
    assertEquals("2026-11-27", boleto.getJSONObject("movement").getString("date"))
  }

  @Test fun blocksNonTransactionsAndOnlyForwardsRedactedFallbackWithConsent() {
    for (notice in listOf("Pix agendado R$ 100,00", "Compra recusada de R$ 25,00", "Saldo disponível de R$ 500,00",
      "Compra aprovada em 3x de R$ 50,00 no crédito", "Pix cancelado de R$ 12,00")) {
      assertNull(notice, BankNotificationParser.capture(notice, captureDate, true))
    }
    val notice = "Pagamento compensado de R$ 24,00. CPF 123.456.789-00, pix email@example.com"
    assertNull(BankNotificationParser.capture(notice, captureDate, false))
    val message = BankNotificationParser.capture(notice, captureDate, true)!!.getString("messageForAnalysis")
    assertTrue(message.contains("R$ 24,00"))
    assertFalse(message.contains("123.456.789-00"))
    assertFalse(message.contains("email@example.com"))
  }

  @Test fun masksCardDigitsInFallbackWhileKeepingTheLocalMatch() {
    for (card in listOf("cartão ****1234", "final do cartão 1234", "cartão de crédito final: 1234")) {
      val notice = "Pagamento compensado de R$ 24,00 no $card"
      val event = BankNotificationParser.capture(notice, captureDate, true)!!
      assertFalse(event.has("movement"))
      assertEquals("1234", event.getString("cardDigits"))
      assertEquals(notice.replace("1234", "[oculto]"), event.getString("messageForAnalysis"))
    }
  }
}
