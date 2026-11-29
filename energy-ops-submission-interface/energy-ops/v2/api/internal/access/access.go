package access

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
)

const Lifetime = 12 * time.Hour

var ErrInvalidLogin = errors.New("Неверный логин или пароль.")

type Account struct {
	Login    string `json:"login"`
	Name     string `json:"name"`
	Role     string `json:"role"`
	RegionID *int64 `json:"regionId,omitempty"`
	BranchID *int64 `json:"branchId,omitempty"`
}

func (a Account) CanWriteReadings() bool {
	switch a.Role {
	case "admin", "employee", "operations", "regional":
		return true
	default:
		return false
	}
}

type Service struct {
	DB        *pgxpool.Pool
	dummyHash []byte
}

func New(db *pgxpool.Pool) (*Service, error) {
	hash, err := bcrypt.GenerateFromPassword([]byte("unused-placeholder-password"), bcrypt.DefaultCost)
	if err != nil {
		return nil, err
	}
	return &Service{DB: db, dummyHash: hash}, nil
}

func (s *Service) Start(ctx context.Context, login, password string) (string, error) {
	if len(login) == 0 || len(login) > 40 || len(password) == 0 || len(password) > 72 {
		return "", ErrInvalidLogin
	}
	var hash []byte
	err := s.DB.QueryRow(ctx, "SELECT password_hash FROM accounts WHERE login=$1", login).Scan(&hash)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	if errors.Is(err, pgx.ErrNoRows) {
		hash = s.dummyHash
	}
	if bcrypt.CompareHashAndPassword(hash, []byte(password)) != nil || err != nil {
		return "", ErrInvalidLogin
	}

	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	token := hex.EncodeToString(raw)
	digest := sha256.Sum256([]byte(token))
	_, err = s.DB.Exec(ctx, "INSERT INTO sessions VALUES ($1,$2,$3)", digest[:], login, time.Now().Add(Lifetime))
	return token, err
}

func (s *Service) Account(ctx context.Context, token string) (Account, error) {
	if len(token) != 64 {
		return Account{}, pgx.ErrNoRows
	}
	digest := sha256.Sum256([]byte(token))
	var a Account
	err := s.DB.QueryRow(ctx, `
		SELECT a.login,a.name,a.role,a.region_id,a.branch_id FROM sessions s
		JOIN accounts a ON a.login=s.login WHERE s.token_hash=$1 AND s.expires_at>now()
	`, digest[:]).Scan(&a.Login, &a.Name, &a.Role, &a.RegionID, &a.BranchID)
	return a, err
}

func (s *Service) End(ctx context.Context, token string) error {
	digest := sha256.Sum256([]byte(token))
	_, err := s.DB.Exec(ctx, "DELETE FROM sessions WHERE token_hash=$1", digest[:])
	return err
}
