package ocr

import (
	"bytes"
	"context"
	"errors"
	"image/jpeg"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

var (
	ErrBusy        = errors.New("Распознавание занято. Повторите чуть позже.")
	ErrUnavailable = errors.New("Распознавание недоступно. Можно ввести значения вручную.")
	ErrImage       = errors.New("Загрузите читаемое фото JPEG размером до 2 МБ.")
	ErrReading     = errors.New("Показание не распознано однозначно. Введите его вручную.")
	slot           = make(chan struct{}, 2)
	valuePattern   = regexp.MustCompile(`^[0-9]{1,14}([.,][0-9]{1,6})?$`)
	receiptLabels  = map[string]*regexp.Regexp{
		"previous": receiptExpression(`(?:предыдущ\p{L}*|начальн\p{L}*)[ \t]+показани\p{L}*`),
		"current":  receiptExpression(`(?:текущ\p{L}*|конечн\p{L}*)[ \t]+показани\p{L}*|показани\p{L}*[ \t]+текущ\p{L}*`),
		"volume":   receiptExpression(`расход(?:[ \t]+за[ \t]+период)?|объ[её]м[ \t]+потребления|потреблено`),
		"tariff":   receiptExpression(`тариф`),
		"amount":   receiptExpression(`начислено(?:[ \t]+за[ \t]+период)?|сумма[ \t]+начисления`),
	}
)

func receiptExpression(label string) *regexp.Regexp {
	return regexp.MustCompile(`(?im)^[ \t]*(?:` + label + `)[ \t]*[:=–-]?[ \t]*([0-9][0-9 \t\x{00a0}\x{202f}]*(?:[.,][0-9]+)?)(?:$|[^0-9.,])`)
}

type Result struct {
	Value  string            `json:"value"`
	Fields map[string]string `json:"fields,omitempty"`
	Text   string            `json:"text,omitempty"`
}

func Receipt(text string) Result {
	fields := map[string]string{}
	for key, pattern := range receiptLabels {
		values := map[string]bool{}
		for _, match := range pattern.FindAllStringSubmatch(text, -1) {
			value := strings.Join(strings.Fields(match[1]), "")
			if valuePattern.MatchString(value) {
				values[strings.ReplaceAll(value, ",", ".")] = true
			}
		}
		if len(values) == 1 {
			for value := range values {
				fields[key] = value
			}
		}
	}
	return Result{Value: fields["current"], Fields: fields}
}

func Recognize(ctx context.Context, binary string, image []byte, receipt bool) (Result, error) {
	info, err := jpeg.DecodeConfig(bytes.NewReader(image))
	if err != nil || info.Width < 5 || info.Height < 5 || int64(info.Width)*int64(info.Height) > 12_000_000 {
		return Result{}, ErrImage
	}
	select {
	case slot <- struct{}{}:
		defer func() { <-slot }()
	default:
		return Result{}, ErrBusy
	}
	ctx, cancel := context.WithTimeout(ctx, 9*time.Second)
	defer cancel()
	if binary == "" {
		binary = "tesseract"
	}
	args := []string{"stdin", "stdout", "-l", "eng", "--psm", "7", "-c", "tessedit_char_whitelist=0123456789,."}
	if receipt {
		args = []string{"stdin", "stdout", "-l", "rus+eng", "--psm", "3"}
	}
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Stdin = bytes.NewReader(image)
	output, err := cmd.Output()
	if err != nil {
		return Result{}, ErrUnavailable
	}
	if receipt {
		text := strings.TrimSpace(string(output))
		result := Receipt(text)
		result.Text = text
		return result, nil
	}
	value := strings.TrimSpace(string(output))
	if !valuePattern.MatchString(value) {
		return Result{}, ErrReading
	}
	return Result{Value: strings.ReplaceAll(value, ",", ".")}, nil
}
