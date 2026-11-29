package ocr

import "testing"

func TestReceiptFields(t *testing.T) {
	text := "Начальный замер: 12\nТекущие показания: 123,75\nРасход за период: 9,10\nНачислено: 24 297,00 ₽\nИтого к оплате: 30 000"
	actual := Receipt(text)
	if actual.Value != "123.75" || actual.Fields["amount"] != "24297.00" || actual.Fields["volume"] != "9.10" {
		t.Fatalf("unexpected parsed receipt: %+v", actual)
	}
	if result := Receipt("Текущие показания: 3\nТекущие показания: 4"); result.Value != "" {
		t.Fatalf("ambiguous OCR accepted: %+v", result)
	}
}
