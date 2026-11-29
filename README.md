# JHipster Ansible

## Prerequisites

### Ansible

You have to install Ansible:

```
sudo apt-add-repository -y ppa:ansible/ansible && \
sudo apt-get update && \
sudo apt-get install -y ansible
```

Or, if you prefer Homebrew:

```
brew install ansible
```

### Projects

Before cloning a project, be sure you already forked it, under GitHub.
Then, all projects are cloned with:
- `origin`: your fork
- `upstream`: the original project


## Roles for cloning project

### Clone single repository

```
ansible-playbook -v playbooks/clone-fork.yml
```

### Clone JHipster projects

```
ansible-playbook -v playbooks/clone-jhipster-projects.yml
```


## Roles for Releases

### jhipster-bom

To prepare locally the release:

```
ansible-playbook -v playbooks/jhipster-bom-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/jhipster-bom-release.yml
```


### react-jhipster

To prepare locally the release:

```
ansible-playbook -v playbooks/react-jhipster-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/react-jhipster-release.yml
```


### generator-jhipster

To prepare locally the release:

```
ansible-playbook -v playbooks/generator-jhipster-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/generator-jhipster-release.yml
```

The prepare playbook asks which branch to release from (`main` by default), checks it out and rebases it on `upstream`. The release playbook pushes the branch that is checked out, so run it right after the prepare playbook.

The release playbook also asks for the npm dist-tag to publish to. Leave it empty to publish as `latest`. npm 11 refuses to apply `latest` to a prerelease, or to a version lower than the highest one published, so:

- publish a beta to `beta`
- publish a maintenance release to a tag like `v9-lts` once a higher major version is out (until then, `latest` is fine)

To release 9.5.0 from the maintenance branch:

```
ansible-playbook -v playbooks/generator-jhipster-prepare.yml -e "release_type=9.5.0 branch=v9.x_maintenance"
ansible-playbook -v playbooks/generator-jhipster-release.yml -e "release_version=v9.5.0"
```

To release a beta:

```
ansible-playbook -v playbooks/generator-jhipster-prepare.yml -e "release_type=10.0.0-beta.1"
ansible-playbook -v playbooks/generator-jhipster-release.yml -e "release_version=v10.0.0-beta.1 npm_tag=beta"
```

### documentation-archive

To prepare locally the release:

```
ansible-playbook -v playbooks/documentation-archive-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/documentation-archive-release.yml
```


### jhipster-control-center

To prepare locally the release:

```
ansible-playbook -v playbooks/jhcc-prepare.yml
```

To publish the release:

```
ansible-playbook -v playbooks/jhcc-release.yml
```
