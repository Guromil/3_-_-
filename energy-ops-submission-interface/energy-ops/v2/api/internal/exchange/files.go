package exchange

import (
	"bytes"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"energyops/internal/metering"
	"github.com/xuri/excelize/v2"
)

const MaxBytes = 2_000_000

func Parse(name string, raw []byte) ([]metering.ImportRow, error) {
	var rows [][]string
	switch strings.ToLower(filepath.Ext(name)) {
	case ".csv":
		if !utf8.Valid(raw) {
			return nil, errors.New("Сохраните CSV в UTF-8.")
		}
		r := csv.NewReader(strings.NewReader(strings.TrimPrefix(string(raw), "\uFEFF")))
		first, _, _ := strings.Cut(string(raw), "\n")
		if strings.Contains(first, ";") {
			r.Comma = ';'
		} else if strings.Contains(first, "\t") {
			r.Comma = '\t'
		}
		r.FieldsPerRecord = -1
		var err error
		rows, err = r.ReadAll()
		if err != nil {
			return nil, errors.New("Проверьте кавычки и разделитель CSV.")
		}
	case ".xlsx":
		book, err := excelize.OpenReader(bytes.NewReader(raw), excelize.Options{UnzipSizeLimit: 8_000_000, UnzipXMLSizeLimit: 8_000_000})
		if err != nil {
			return nil, errors.New("Не удалось прочитать XLSX. Проверьте формат и размер файла.")
		}
		defer book.Close()
		sheet := book.GetSheetName(0)
		rows, err = book.GetRows(sheet)
		if err != nil {
			return nil, errors.New("Не удалось прочитать первый лист XLSX.")
		}
		for index, row := range rows {
			if len(row) > 60 {
				return nil, errors.New("В файле допустимо до 60 столбцов.")
			}
			if len(rows) > 2001 {
				return nil, errors.New("В файле допустимо до 2000 показаний.")
			}
			for col := range row {
				cell, _ := excelize.CoordinatesToCellName(col+1, index+1)
				kind, _ := book.GetCellType(sheet, cell)
				if kind == excelize.CellTypeFormula {
					return nil, errors.New("В файле показаний используйте значения вместо формул.")
				}
			}
		}
		cols := indexHeaders(rows)
		if cols[1] >= 0 {
			for i, row := range rows {
				if i == 0 || len(row) <= cols[1] {
					continue
				}
				if date, ok := excelDate(row[cols[1]]); ok {
					row[cols[1]] = date
				}
			}
		}
	default:
		return nil, errors.New("Загрузите файл CSV или XLSX.")
	}
	if len(rows) > 2001 {
		return nil, errors.New("В файле допустимо до 2000 показаний.")
	}
	columns := indexHeaders(rows)
	if columns[0] < 0 || columns[1] < 0 || columns[2] < 0 {
		return nil, errors.New("В заголовке нужны столбцы meter, day, value.")
	}
	results := make([]metering.ImportRow, 0, len(rows)-1)
	for index, row := range rows[1:] {
		if len(row) > 60 {
			return nil, errors.New("В файле допустимо до 60 столбцов.")
		}
		if strings.TrimSpace(strings.Join(row, "")) == "" {
			continue
		}
		cell := func(col int) string {
			if col >= len(row) {
				return ""
			}
			return strings.TrimSpace(row[col])
		}
		meter, _ := strconv.ParseInt(cell(columns[0]), 10, 64)
		results = append(results, metering.ImportRow{Row: index + 2, Input: metering.Input{MeterID: meter, Day: cell(columns[1]), Value: cell(columns[2])}})
	}
	if len(results) == 0 {
		return nil, errors.New("Файл не содержит показаний.")
	}
	return results, nil
}

func indexHeaders(rows [][]string) [3]int {
	mapping := [3]int{-1, -1, -1}
	if len(rows) == 0 {
		return mapping
	}
	for col, header := range rows[0] {
		switch strings.ToLower(strings.TrimSpace(header)) {
		case "meter", "счётчик", "счетчик", "id счётчика":
			mapping[0] = col
		case "day", "дата":
			mapping[1] = col
		case "value", "показание":
			mapping[2] = col
		}
	}
	return mapping
}

func excelDate(value string) (string, bool) {
	for _, layout := range []string{time.DateOnly, "02.01.2006", "1/2/06", "1/2/2006"} {
		if t, err := time.Parse(layout, value); err == nil {
			return t.Format(time.DateOnly), true
		}
	}
	return "", false
}

func Write(w io.Writer, format string, rows [][]any) error {
	if format == "xlsx" {
		book := excelize.NewFile()
		defer book.Close()
		sheet := book.GetSheetName(0)
		for index, row := range rows {
			if err := book.SetSheetRow(sheet, fmt.Sprintf("A%d", index+1), &row); err != nil {
				return err
			}
		}
		return book.Write(w)
	}
	if _, err := io.WriteString(w, "\uFEFF"); err != nil {
		return err
	}
	writer := csv.NewWriter(w)
	writer.Comma = ';'
	for _, row := range rows {
		record := make([]string, len(row))
		for i, cell := range row {
			if cell == nil {
				continue
			}
			record[i] = fmt.Sprint(cell)
			if text, ok := cell.(string); ok {
				lead := strings.TrimLeft(text, " ")
				if lead != "" && strings.ContainsRune("=+-@\t\r\n", rune(lead[0])) {
					record[i] = "'" + record[i]
				}
			}
		}
		if err := writer.Write(record); err != nil {
			return err
		}
	}
	writer.Flush()
	return writer.Error()
}
