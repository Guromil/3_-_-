package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"energyops/internal/access"
	"energyops/internal/database"
	"energyops/internal/httpapi"
	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		slog.Error("energy api stopped", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	dbURL := os.Getenv("DATABASE_URL")
	origin := os.Getenv("PUBLIC_ORIGIN")
	password := os.Getenv("ENERGY_TEST_PASSWORD")
	mode := os.Getenv("ENERGY_MODE")
	if mode != "" && mode != "work" && mode != "test" {
		return errors.New("set ENERGY_MODE to work or test")
	}
	withFixtures := mode == "test"
	if dbURL == "" || origin == "" {
		return errors.New("set DATABASE_URL and PUBLIC_ORIGIN")
	}
	if withFixtures && (len(password) < 12 || len(password) > 72) {
		return errors.New("set ENERGY_TEST_PASSWORD (12–72 bytes)")
	}
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := database.Migrate(startup, pool); err != nil {
		return err
	}
	accounts, err := access.New(pool)
	if err != nil {
		return err
	}
	host := os.Getenv("HTTP_ADDR")
	if host == "" {
		host = "127.0.0.1:8090"
	}
	hostName, _, _ := net.SplitHostPort(host)
	website, parseErr := url.Parse(origin)
	local := parseErr == nil && net.ParseIP(hostName).IsLoopback() &&
		(website.Hostname() == "localhost" || net.ParseIP(website.Hostname()).IsLoopback())
	if withFixtures {
		if err := database.SeedFixtures(startup, pool, password); err != nil {
			return err
		}
	} else {
		empty, err := accounts.SetupNeeded(startup)
		if err != nil {
			return err
		}
		if empty {
			if admin := os.Getenv("ENERGY_ADMIN_PASSWORD"); admin != "" {
				if err := accounts.FirstAdmin(startup, access.NewAccount{Login: "admin", Name: "Администратор", Password: admin}); err != nil {
					return err
				}
			} else if !local {
				return errors.New("set ENERGY_ADMIN_PASSWORD for the first administrator")
			}
		}
	}
	api := httpapi.Server{DB: pool, Access: accounts, SecureCookie: os.Getenv("SECURE_COOKIE") == "1",
		PublicOrigin: origin, LocalSetup: !withFixtures && local}
	server := &http.Server{Addr: host, Handler: api.Handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 12 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	slog.Info("energy api ready", "address", host)
	err = server.ListenAndServe()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
