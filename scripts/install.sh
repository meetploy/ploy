#!/bin/bash

set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# Configuration
REPO_URL="https://github.com/meetploy/ploy"
RAW_BASE_URL="https://raw.githubusercontent.com/meetploy/ploy/main"
INSTALL_DIR="${INSTALL_DIR:-/opt/ploy}"

# Function to print colored output
print_status() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

print_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

print_warning() {
    echo -e "${YELLOW}[WARNING]${NC} $1"
}

print_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

print_header() {
    echo -e "${CYAN}"
    echo "╔═══════════════════════════════════════════════════════════════╗"
    echo "║                                                               ║"
    echo "║                     PLOY INSTALLER                            ║"
    echo "║                                                               ║"
    echo "║   Self-hostable serverless deployment platform                ║"
    echo "║                                                               ║"
    echo "╚═══════════════════════════════════════════════════════════════╝"
    echo -e "${NC}"
}

# Function to show help
show_help() {
    cat << EOF
Usage: $0 <mode> [OPTIONS]

Install Ploy - a self-hostable serverless deployment platform

REQUIRED ARGUMENT:
    simple              Use unified docker-compose (all services in one container)
    prod                Use split docker-compose (separate containers per service)

OPTIONS:
    --install-dir DIR   Installation directory (default: /opt/ploy)
    --skip-deps         Skip dependency installation
    --help              Show this help message

Examples:
    $0 simple           # Install using unified compose (simpler, good for testing)
    $0 prod             # Install using split compose (recommended for production)
    $0 prod --install-dir /home/user/ploy  # Install to custom directory

EOF
}

# Detect OS and package manager
detect_os() {
    if [ -f /etc/os-release ]; then
        . /etc/os-release
        OS=$ID
        OS_VERSION=$VERSION_ID
    elif [ -f /etc/redhat-release ]; then
        OS="rhel"
    else
        OS=$(uname -s)
    fi

    print_status "Detected OS: $OS"
}

# Detect package manager
detect_package_manager() {
    if command -v apt-get &> /dev/null; then
        PKG_MANAGER="apt"
    elif command -v dnf &> /dev/null; then
        PKG_MANAGER="dnf"
    elif command -v yum &> /dev/null; then
        PKG_MANAGER="yum"
    elif command -v pacman &> /dev/null; then
        PKG_MANAGER="pacman"
    elif command -v zypper &> /dev/null; then
        PKG_MANAGER="zypper"
    else
        print_error "Unsupported package manager. Please install Docker manually."
        exit 1
    fi

    print_status "Detected package manager: $PKG_MANAGER"
}

# Check if running as root or with sudo
check_root() {
    if [ "$EUID" -ne 0 ]; then
        print_error "This script requires root privileges. Please run with sudo."
        exit 1
    fi
}

# Install Docker
install_docker() {
    if command -v docker &> /dev/null; then
        print_success "Docker is already installed: $(docker --version)"
        return 0
    fi

    print_status "Installing Docker..."

    case $PKG_MANAGER in
        apt)
            # Install prerequisites
            apt-get update
            apt-get install -y ca-certificates curl gnupg lsb-release

            # Add Docker's official GPG key
            install -m 0755 -d /etc/apt/keyrings
            curl -fsSL https://download.docker.com/linux/$OS/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
            chmod a+r /etc/apt/keyrings/docker.gpg

            # Set up the repository
            echo \
                "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/$OS \
                $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
                tee /etc/apt/sources.list.d/docker.list > /dev/null

            # Install Docker Engine
            apt-get update
            apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
            ;;

        dnf|yum)
            # Install prerequisites
            $PKG_MANAGER install -y dnf-plugins-core || $PKG_MANAGER install -y yum-utils

            # Add Docker repository
            $PKG_MANAGER config-manager --add-repo https://download.docker.com/linux/fedora/docker-ce.repo 2>/dev/null || \
            $PKG_MANAGER config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo 2>/dev/null || \
            $PKG_MANAGER config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo 2>/dev/null

            # Install Docker Engine
            $PKG_MANAGER install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
            ;;

        pacman)
            pacman -Sy --noconfirm docker docker-compose
            ;;

        zypper)
            zypper install -y docker docker-compose
            ;;

        *)
            print_error "Unsupported package manager: $PKG_MANAGER"
            exit 1
            ;;
    esac

    # Start and enable Docker service
    systemctl start docker
    systemctl enable docker

    print_success "Docker installed successfully: $(docker --version)"
}

# Install Docker Compose (if not using compose plugin)
install_docker_compose() {
    # Check if docker compose (plugin) is available
    if docker compose version &> /dev/null; then
        print_success "Docker Compose plugin is available: $(docker compose version)"
        COMPOSE_CMD="docker compose"
        return 0
    fi

    # Check if docker-compose (standalone) is available
    if command -v docker-compose &> /dev/null; then
        print_success "Docker Compose is already installed: $(docker-compose --version)"
        COMPOSE_CMD="docker-compose"
        return 0
    fi

    print_status "Installing Docker Compose..."

    # Install standalone docker-compose
    COMPOSE_VERSION=$(curl -s https://api.github.com/repos/docker/compose/releases/latest | grep -Po '"tag_name": "\K.*?(?=")')
    ARCH=$(uname -m)

    if [ "$ARCH" = "x86_64" ]; then
        ARCH="x86_64"
    elif [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
        ARCH="aarch64"
    else
        print_error "Unsupported architecture: $ARCH"
        exit 1
    fi

    curl -SL "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-${ARCH}" -o /usr/local/bin/docker-compose
    chmod +x /usr/local/bin/docker-compose

    print_success "Docker Compose installed successfully: $(docker-compose --version)"
    COMPOSE_CMD="docker-compose"
}

# Install additional dependencies
install_dependencies() {
    print_status "Installing additional dependencies..."

    case $PKG_MANAGER in
        apt)
            apt-get install -y curl wget git
            ;;
        dnf|yum)
            $PKG_MANAGER install -y curl wget git
            ;;
        pacman)
            pacman -Sy --noconfirm curl wget git
            ;;
        zypper)
            zypper install -y curl wget git
            ;;
    esac

    print_success "Dependencies installed successfully"
}

# Get public IP address
get_public_ip() {
    # Try multiple services to get public IP
    PUBLIC_IP=$(curl -s --max-time 5 https://api.ipify.org 2>/dev/null || \
                curl -s --max-time 5 https://ifconfig.me 2>/dev/null || \
                curl -s --max-time 5 https://icanhazip.com 2>/dev/null || \
                curl -s --max-time 5 https://ipecho.net/plain 2>/dev/null || \
                echo "localhost")

    echo "$PUBLIC_IP"
}

# Download and setup docker-compose files
# Print a random 64-character hex secret
generate_secret() {
    if command -v openssl &> /dev/null; then
        openssl rand -hex 32
    else
        od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
    fi
}

setup_compose_files() {
    local mode=$1

    print_status "Setting up Ploy in $INSTALL_DIR..."

    # Create installation directory
    mkdir -p "$INSTALL_DIR"
    cd "$INSTALL_DIR"

    # Check if docker-compose.yml already exists (skip download)
    if [ -f docker-compose.yml ]; then
        print_status "docker-compose.yml already exists, skipping download"
    elif [ "$mode" = "simple" ]; then
        print_status "Downloading unified docker-compose file..."
        curl -fsSL "${RAW_BASE_URL}/infra/docker-compose.unified.yml" -o docker-compose.yml
    else
        print_status "Downloading split docker-compose file..."
        curl -fsSL "${RAW_BASE_URL}/infra/docker-compose.split.yml" -o docker-compose.yml
    fi

    # Create sample .env file if it doesn't exist
    if [ ! -f .env ]; then
        print_status "Creating sample .env file..."
        cat > .env << 'ENVEOF'
# Ploy Environment Configuration
# Copy this file to .env and modify as needed

# Database
POSTGRES_USER=postgres
POSTGRES_PASSWORD=ploy_secure_password_change_me
POSTGRES_DB=ploy

# Redis
REDIS_PASSWORD=redis_secure_password_change_me

# Authentication (REQUIRED - generate secure values)
AUTH_SECRET=change_me_to_a_secure_random_string

# GitHub OAuth (REQUIRED for GitHub integration)
# Create a GitHub OAuth App at: https://github.com/settings/developers
GITHUB_CLIENT_ID=your_github_client_id
GITHUB_CLIENT_SECRET=your_github_client_secret

# URLs (update these for your domain)
# UI_URL=https://your-domain.com
# PUBLIC_PROTOCOL=https   # http when deployments are served without TLS
# API_URL=https://api.your-domain.com
# COOKIE_DOMAIN=your-domain.com
# PASSKEY_RP_ID=your-domain.com

# Optional: Analytics
# POSTHOG_KEY=
# POSTHOG_HOST=

# Optional: Stripe
# STRIPE_SECRET_KEY=
# STRIPE_WEBHOOK_SECRET=
ENVEOF
        # Never start with the sample secrets above: they are public, and a
        # known AUTH_SECRET lets anyone forge sessions.
        sed -i.bak \
            -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(generate_secret)/" \
            -e "s/^REDIS_PASSWORD=.*/REDIS_PASSWORD=$(generate_secret)/" \
            -e "s/^AUTH_SECRET=.*/AUTH_SECRET=$(generate_secret)/" \
            .env
        rm -f .env.bak
        chmod 600 .env
        print_warning "Created .env file with generated secrets. Please edit it with the rest of your configuration!"
    fi

    print_success "Compose files downloaded to $INSTALL_DIR"
}

# Start Ploy services
start_services() {
    print_status "Starting Ploy services..."

    cd "$INSTALL_DIR"

    # Pull images first
    $COMPOSE_CMD pull

    # Start services
    $COMPOSE_CMD up -d

    print_success "Ploy services started"
}

# Print installation summary
print_summary() {
    local mode=$1
    local public_ip
    public_ip=$(get_public_ip)

    echo ""
    echo -e "${GREEN}╔═══════════════════════════════════════════════════════════════╗${NC}"
    echo -e "${GREEN}║                                                               ║${NC}"
    echo -e "${GREEN}║               INSTALLATION COMPLETE!                          ║${NC}"
    echo -e "${GREEN}║                                                               ║${NC}"
    echo -e "${GREEN}╚═══════════════════════════════════════════════════════════════╝${NC}"
    echo ""

    echo -e "${CYAN}Installation Details:${NC}"
    echo "  Mode:              $mode"
    echo "  Install Directory: $INSTALL_DIR"
    echo "  Compose Command:   $COMPOSE_CMD"
    echo ""

    echo -e "${CYAN}Services (accessible via your server's IP: ${public_ip}):${NC}"
    echo ""

    if [ "$mode" = "simple" ]; then
        echo "  UI (Dashboard):     http://${public_ip}:3002"
        echo "  API:                http://${public_ip}:4002"
        echo "  Docs:               http://${public_ip}:3005"
        echo "  Handler:            http://${public_ip}:8080"
    else
        echo "  UI (Dashboard):     http://${public_ip}:3002"
        echo "  API:                http://${public_ip}:4002"
        echo "  Docs:               http://${public_ip}:3005"
        echo "  Handler:            http://${public_ip}:8080"
        echo "  Internal:           http://${public_ip}:4003"
        echo "  DB Service:         http://${public_ip}:8083"
    fi

    echo ""
    echo -e "${CYAN}Next Steps:${NC}"
    echo "  1. Edit the configuration file: ${INSTALL_DIR}/.env"
    echo "  2. Set up GitHub OAuth credentials for authentication"
    echo "  3. Restart services after configuration: cd ${INSTALL_DIR} && $COMPOSE_CMD up -d"
    echo ""

    echo -e "${CYAN}Useful Commands:${NC}"
    echo "  View logs:          cd ${INSTALL_DIR} && $COMPOSE_CMD logs -f"
    echo "  Stop services:      cd ${INSTALL_DIR} && $COMPOSE_CMD down"
    echo "  Restart services:   cd ${INSTALL_DIR} && $COMPOSE_CMD restart"
    echo "  Update images:      cd ${INSTALL_DIR} && $COMPOSE_CMD pull && $COMPOSE_CMD up -d"
    echo ""

    echo -e "${CYAN}Documentation:${NC}"
    echo "  Local:              http://${public_ip}:3005"
    echo "  Online:             https://docs.meetploy.com"
    echo "  GitHub:             ${REPO_URL}"
    echo ""

    print_success "Enjoy using Ploy!"
}

# Main installation function
main() {
    print_header

    # Parse arguments
    MODE=""
    SKIP_DEPS=false

    while [[ $# -gt 0 ]]; do
        case $1 in
            simple|prod)
                MODE="$1"
                shift
                ;;
            --install-dir)
                INSTALL_DIR="$2"
                shift 2
                ;;
            --skip-deps)
                SKIP_DEPS=true
                shift
                ;;
            --help|-h)
                show_help
                exit 0
                ;;
            *)
                print_error "Unknown option: $1"
                show_help
                exit 1
                ;;
        esac
    done

    # Validate required argument
    if [ -z "$MODE" ]; then
        print_error "Missing required argument: installation mode (simple or prod)"
        echo ""
        show_help
        exit 1
    fi

    print_status "Installation mode: $MODE"
    print_status "Installation directory: $INSTALL_DIR"

    # Check root privileges
    check_root

    # Detect OS and package manager
    detect_os
    detect_package_manager

    # Install dependencies
    if [ "$SKIP_DEPS" = false ]; then
        install_dependencies
        install_docker
        install_docker_compose
    else
        print_warning "Skipping dependency installation"
        # Still need to detect compose command
        if docker compose version &> /dev/null; then
            COMPOSE_CMD="docker compose"
        elif command -v docker-compose &> /dev/null; then
            COMPOSE_CMD="docker-compose"
        else
            print_error "Docker Compose not found. Please install it or remove --skip-deps flag."
            exit 1
        fi
    fi

    # Setup compose files
    setup_compose_files "$MODE"

    # Start services
    start_services

    # Print summary
    print_summary "$MODE"
}

# Run main function
main "$@"
